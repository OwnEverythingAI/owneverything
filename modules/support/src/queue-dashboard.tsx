import { useEffect, useState, type ReactNode } from "react";
import { z } from "zod";
import { ChartBar } from "@phosphor-icons/react/ChartBar";
import {
  errorText,
  formatDateTime,
  type ActionClient,
} from "@owneverything/core/web";
import { SupportDashboard } from "@owneverything/contracts";
import {
  calendarSummary,
  statusName,
  workflowFor,
  type Desk,
} from "./desk-model.ts";
import { StatusLabel } from "./desk-web.tsx";
import { Owen } from "@owneverything/ui";

type Dashboard = z.infer<typeof SupportDashboard>;
const slaLabels = {
  breached: "Breached",
  due_soon: "Due within 1h",
  on_track: "On track",
  paused: "Paused",
} as const;
const slaTones = { breached: " danger", due_soon: " warn", on_track: "", paused: "" };

/**
 * Stored tickets counted per queue by status and SLA state, for everyone or
 * for the current member. Each count opens the matching ticket list.
 */
export function QueueDashboard({
  actions,
  desk,
  mine,
  revision,
  notices,
  setMine,
  openTickets,
}: {
  actions: ActionClient;
  desk: Desk;
  mine: boolean;
  revision: number;
  /** Page-level messages, shown under the toolbar. */
  notices: ReactNode;
  setMine(mine: boolean): void;
  openTickets(filter: {
    queue: string;
    status?: string;
    sla?: keyof typeof slaLabels;
  }): void;
}) {
  const [data, setData] = useState<Dashboard | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError("");
    void actions
      .execute("support.dashboard.get", { assignment: mine ? "mine" : "any" })
      .then((result) => {
        if (!cancelled) setData(SupportDashboard.parse(result));
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, mine, revision]);
  const totals = (data?.queues ?? []).reduce(
    (sum, queue) => {
      sum.open += queue.total - queue.categories.resolved - queue.categories.closed;
      sum.breached += queue.sla.breached;
      sum.dueSoon += queue.sla.due_soon;
      return sum;
    },
    { open: 0, breached: 0, dueSoon: 0 },
  );
  return (
    <>
      <div className="view-toolbar">
        <div className="segmented" role="group" aria-label="Tickets counted">
          <button type="button" aria-pressed={!mine} onClick={() => setMine(false)}>
            Everyone
          </button>
          <button type="button" aria-pressed={mine} onClick={() => setMine(true)}>
            Assigned to me
          </button>
        </div>
      </div>
      {notices}
      <div className="view-body reading">
        {error ? (
          <p role="alert" className="notice danger">
            {error}
          </p>
        ) : !data ? (
          <p role="status" className="module-status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading queue counts…
          </p>
        ) : (
          <section className="support-dashboard" aria-label="Queue dashboard">
            <div className="stat-grid">
              <div className="stat-tile">
                <span className="stat-label">Not resolved</span>
                <span className="stat-value">{totals.open}</span>
                <span className="stat-detail">New, open and pending tickets</span>
              </div>
              <div className="stat-tile">
                <span className="stat-label">SLA breached</span>
                <span className="stat-value">{totals.breached}</span>
                <span className="stat-detail">
                  A response or resolution target has passed
                </span>
              </div>
              <div className="stat-tile">
                <span className="stat-label">Due within an hour</span>
                <span className="stat-value">{totals.dueSoon}</span>
                <span className="stat-detail">
                  A target falls due in the next hour
                </span>
              </div>
            </div>
            <p className="record-caption">
              Counted{" "}
              <time dateTime={data.generatedAt}>
                {formatDateTime(data.generatedAt)}
              </time>
              . SLA times use business hours ({calendarSummary(desk.calendar)}),
              no holidays.
            </p>
            {!data.queues.length ? (
              <div className="empty-state">
                <ChartBar size={20} aria-hidden="true" />
                <h2>{mine ? "Nothing assigned to you" : "No tickets yet"}</h2>
                <p>
                  {mine
                    ? "Tickets assigned to you are counted here by queue."
                    : "Tickets are counted here by queue once the first one is created."}
                </p>
              </div>
            ) : (
              <ul className="support-queue-list">
                {data.queues.map((queue) => {
                  const statuses = workflowFor(desk, queue.queue).statuses;
                  const order = (key: string) => {
                    const index = statuses.findIndex((s) => s.key === key);
                    return index < 0 ? statuses.length : index;
                  };
                  return (
                    <li key={queue.queue} aria-label={`Queue ${queue.queue}`}>
                      <div className="support-queue-head">
                        <button
                          className="record-link"
                          onClick={() => openTickets({ queue: queue.queue })}
                        >
                          {queue.queue}
                        </button>
                        <span className="count">
                          {queue.total} {queue.total === 1 ? "ticket" : "tickets"}
                        </span>
                      </div>
                      <div className="support-queue-counts">
                        <div role="group" aria-label={`${queue.queue} by status`}>
                          {[...queue.statuses]
                            .sort((a, b) => order(a.status) - order(b.status))
                            .map((entry) => (
                              <button
                                key={entry.status}
                                className="quiet"
                                onClick={() =>
                                  openTickets({
                                    queue: queue.queue,
                                    status: entry.status,
                                  })
                                }
                              >
                                <StatusLabel
                                  category={
                                    statuses.find((s) => s.key === entry.status)
                                      ?.category
                                  }
                                  name={statusName(desk, queue.queue, entry.status)}
                                />
                                <strong className="numeric">{entry.tickets}</strong>
                              </button>
                            ))}
                        </div>
                        <div
                          className="support-queue-sla"
                          role="group"
                          aria-label={`${queue.queue} by SLA`}
                        >
                          {(Object.keys(slaLabels) as (keyof typeof slaLabels)[]).map(
                            (state) => (
                              <button
                                key={state}
                                className="quiet"
                                disabled={!queue.sla[state]}
                                onClick={() =>
                                  openTickets({ queue: queue.queue, sla: state })
                                }
                              >
                                <span
                                  className={`badge${queue.sla[state] ? slaTones[state] : ""}`}
                                >
                                  {slaLabels[state]}
                                </span>
                                <strong className="numeric">{queue.sla[state]}</strong>
                              </button>
                            ),
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}
      </div>
    </>
  );
}
