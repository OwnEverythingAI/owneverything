import { useEffect, useState } from "react";
import type { z } from "zod";
import { DealForecast } from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import { formatMinor } from "./money.ts";
import { errorText } from "./web-data.ts";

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
    <section className="crm-forecast" aria-labelledby="crm-forecast-title">
      <div className="crm-forecast-head">
        <h2 id="crm-forecast-title">Forecast</h2>
        <label>
          From
          <input
            type="month"
            value={fromMonth}
            onChange={(e) => e.target.value && setFromMonth(e.target.value)}
          />
        </label>
        <label>
          Months
          <select value={months} onChange={(e) => setMonths(Number(e.target.value))}>
            {[1, 3, 6, 12].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="crm-estimate-note">
        Configured estimate: open deals × the stage probability (or the deal's override).
        It is not a prediction or a commitment, and currencies are never combined.
      </p>
      {error && <p role="alert">{error}</p>}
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
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th>{caption === "By owner" ? "Owner" : "Period"}</th>
            <th className="numeric">Deals</th>
            <th className="numeric">Value</th>
            <th className="numeric">Weighted</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.key}:${row.currency}`}>
              <td>{row.label}</td>
              <td className="numeric">{row.count}</td>
              <td className="numeric">{formatMinor(row.valueMinor, row.currency)}</td>
              <td className="numeric">
                <strong>{formatMinor(row.weightedMinor, row.currency)}</strong>
              </td>
            </tr>
          ))}
          {!rows.length && (
            <tr>
              <td colSpan={4} className="record-caption">
                No open deals in this window.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
