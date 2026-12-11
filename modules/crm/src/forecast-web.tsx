import { useEffect, useState } from "react";
import type { z } from "zod";
import { DealForecast } from "@owneverything/contracts";
import { errorText, type ActionClient } from "@owneverything/core/web";
import { formatMinor } from "./money.ts";
import { Owen } from "@owneverything/ui";

const thisMonth = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
};
const periodLabel = (period: string) =>
  period === "undated"
    ? "No close date"
    : period === "earlier"
      ? "Expected earlier"
      : new Date(`${period}-01T00:00:00`).toLocaleDateString("en-US", {
          month: "short",
          year: "numeric",
        });

/** A small, honestly labeled weighted forecast per owner and month. */
export function ForecastSummary({ actions, revision }: { actions: ActionClient; revision: number }) {
  const [fromMonth, setFromMonth] = useState(thisMonth());
  const [months, setMonths] = useState(3);
  const [data, setData] = useState<z.infer<typeof DealForecast> | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    setError("");
    void actions
      .execute("crm.deal.forecast", { fromMonth, months })
      .then((value) => !cancelled && setData(DealForecast.parse(value)))
      .catch((cause) => !cancelled && setError(errorText(cause)));
    return () => {
      cancelled = true;
    };
  }, [actions, fromMonth, months, revision]);
  return (
    <section className="view-body reading crm-forecast" aria-labelledby="crm-forecast-title">
      <div className="module-section-heading">
        <div>
          <h2 id="crm-forecast-title">Weighted forecast</h2>
          <p>
            Open deals × the stage probability, or the deal's own probability when it has one. An
            estimate, not a commitment. Currencies are never combined.
          </p>
        </div>
        <div className="toolbar-actions">
          <label className="crm-forecast-from">
            <span>From</span>
            <input
              type="month"
              value={fromMonth}
              onChange={(e) => e.target.value && setFromMonth(e.target.value)}
            />
          </label>
          <label className="select-prefixed">
            <span>Months</span>
            <select
              className="quiet"
              value={months}
              onChange={(e) => setMonths(Number(e.target.value))}
            >
              {[1, 3, 6, 12].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      {!data && !error && (
        <p className="module-status" role="status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading forecast…
        </p>
      )}
      {data && (
        <div className="crm-forecast-grid">
          <ForecastTable
            caption="By owner"
            rows={data.byOwner.map((r) => ({ ...r, key: r.ownerId ?? "none", label: r.ownerName ?? (r.ownerId ? "Former member" : "Unassigned") }))}
          />
          <ForecastTable
            caption="By expected close"
            rows={data.byPeriod.map((r) => ({ ...r, key: r.period, label: periodLabel(r.period) }))}
          />
        </div>
      )}
    </section>
  );
}
function ForecastTable({
  caption,
  rows,
}: {
  caption: string;
  rows: { key: string; label: string; currency: string; count: number; valueMinor: string; weightedMinor: string }[];
}) {
  return (
    <div className="table-scroll">
      <table className="list-table">
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th>{caption === "By owner" ? "Owner" : "Period"}</th>
            <th>Currency</th>
            <th className="numeric">Deals</th>
            <th className="numeric crm-forecast-value">Value</th>
            <th className="numeric">Weighted</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.key}:${row.currency}`}>
              <td>{row.label}</td>
              <td className="muted">{row.currency}</td>
              <td className="numeric">{row.count}</td>
              <td className="numeric crm-forecast-value">{formatMinor(row.valueMinor, row.currency)}</td>
              <td className="numeric">{formatMinor(row.weightedMinor, row.currency)}</td>
            </tr>
          ))}
          {!rows.length && (
            <tr>
              <td colSpan={5} className="muted">
                No open deals in this window.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
