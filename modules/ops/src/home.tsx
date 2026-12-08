import { useEffect, useState } from "react";
import { z } from "zod";
import { AlertSummary } from "@owneverything/contracts";
import type { ModulePageProps } from "@owneverything/core/web";
import { errorText } from "./web-shared.ts";

/** Counts of stored alert records only; no live telemetry or health claims. */
export function OpsHome({ actions, records }: ModulePageProps) {
  const [summary, setSummary] = useState<z.infer<typeof AlertSummary> | null>(
    null,
  );
  const [error, setError] = useState("");
  const allowed = Boolean(actions?.permissions.includes("ops:read"));
  useEffect(() => {
    if (!actions || !allowed) return;
    let cancelled = false;
    setError("");
    void actions
      .execute("ops.alert.summary", {})
      .then((value) => {
        if (!cancelled) setSummary(AlertSummary.parse(value));
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, allowed, records?.revision]);
  return (
    <section className="ops-home" aria-label="Firing alerts">
      <div className="home-module-summary">
        <div>
          <h2>Firing alerts</h2>
          <p>
            Counts of alerts recorded from signed sources. This is not live
            monitoring.
          </p>
        </div>
        {allowed && (
          <a className="button-link" href="/ops">
            Review alerts
          </a>
        )}
      </div>
      {!allowed ? (
        <p className="module-empty">
          Alert access is not available for this role.
        </p>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : !summary ? (
        <p role="status" className="module-status">
          Loading alerts…
        </p>
      ) : (
        <p className="module-empty">
          {summary.firing === 0
            ? "No recorded alerts are firing."
            : `${summary.firing} recorded ${summary.firing === 1 ? "alert is" : "alerts are"} firing; ${summary.firingWithoutTicket} without a linked ticket.`}
        </p>
      )}
    </section>
  );
}
