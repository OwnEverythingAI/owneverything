import { useEffect, useState } from "react";
import { z } from "zod";
import type { ActionClient } from "@owneverything/core/web";
import { SupportDashboard } from "@owneverything/contracts";
import {
  categoryLabels,
  calendarSummary,
  statusName,
  workflowFor,
  type Desk,
} from "./desk-model.ts";
import { slaState } from "./sla.ts";
import { demoTickets, errorText } from "./web-data.ts";

type Dashboard = z.infer<typeof SupportDashboard>;
type Category = keyof typeof categoryLabels;
const categories = Object.keys(categoryLabels) as Category[];
const slaLabels = {
  breached: "Breached",
  due_soon: "Due within 1h",
  on_track: "On track",
  paused: "Paused",
} as const;

/** Counts from the demo fixtures, computed the same way as the server. */
function demoDashboard(now: Date): Dashboard {
  const queues = new Map<string, Dashboard["queues"][number]>();
  for (const ticket of demoTickets) {
    let entry = queues.get(ticket.queue);
    if (!entry) {
      entry = {
        queue: ticket.queue,
        total: 0,
        categories: { new: 0, open: 0, pending: 0, resolved: 0, closed: 0 },
        statuses: [],
        sla: { breached: 0, due_soon: 0, on_track: 0, paused: 0, none: 0 },
      };
      queues.set(ticket.queue, entry);
    }
    entry.total++;
    entry.categories[ticket.statusCategory]++;
    entry.sla[slaState(ticket, now)]++;
    const status = entry.statuses.find((s) => s.status === ticket.status);
    if (status) status.tickets++;
    else entry.statuses.push({ status: ticket.status, tickets: 1 });
  }
  return {
    generatedAt: now.toISOString(),
    queues: [...queues.values()].sort((a, b) => a.queue.localeCompare(b.queue)),
  };
}

export function QueueDashboard({
  actions,
  desk,
  mine,
  revision,
  openTickets,
}: {
  actions: ActionClient | undefined;
  desk: Desk;
  mine: boolean;
  revision: number;
  openTickets(filter: {
    queue: string;
    category?: Category;
    status?: string;
    sla?: keyof typeof slaLabels;
  }): void;
}) {
  const [data, setData] = useState<Dashboard | null>(
    actions ? null : demoDashboard(new Date()),
  );
  const [error, setError] = useState("");
  useEffect(() => {
    if (!actions) return;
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
  if (error)
    return (
      <p role="alert" className="action-error">
        {error}
      </p>
    );
  if (!data) return <p role="status">Loading queue counts…</p>;
  const order = (queueName: string, key: string) => {
    const index = workflowFor(desk, queueName).statuses.findIndex((s) => s.key === key);
    return index < 0 ? 99 : index;
  };
  const totals = data.queues.reduce(
    (sum, queue) => {
      sum.open += queue.total - queue.categories.resolved - queue.categories.closed;
      sum.breached += queue.sla.breached;
      sum.dueSoon += queue.sla.due_soon;
      return sum;
    },
    { open: 0, breached: 0, dueSoon: 0 },
  );
  return (
    <section className="support-dashboard" aria-label="Queue dashboard">
      <div className="support-dashboard-summary">
        <div>
          <span className="support-stat">{totals.open}</span>
          <span>not resolved</span>
        </div>
        <div className={totals.breached ? "alert" : ""}>
          <span className="support-stat">{totals.breached}</span>
          <span>SLA breached</span>
        </div>
        <div>
          <span className="support-stat">{totals.dueSoon}</span>
          <span>due within an hour</span>
        </div>
        <p>
          Stored tickets counted at {data.generatedAt.slice(11, 16)} UTC.
          SLA times use business hours ({calendarSummary(desk.calendar)}), no
          holidays.
        </p>
      </div>
      {!data.queues.length ? (
        <p className="support-note-hint">
          {mine ? "No tickets are assigned to you." : "No tickets yet."}
        </p>
      ) : (
        <ul className="support-queue-list">
          {data.queues.map((queue) => (
            <li key={queue.queue} aria-label={`Queue ${queue.queue}`}>
              <div className="support-queue-head">
                <button
                  className="record-link"
                  onClick={() => openTickets({ queue: queue.queue })}
                >
                  {queue.queue}
                </button>
                <span>{queue.total} tickets</span>
              </div>
              <div className="support-queue-bar" aria-hidden="true">
                {categories.map((category) =>
                  queue.categories[category] ? (
                    <span
                      key={category}
                      className={`cat-${category}`}
                      style={{ flexGrow: queue.categories[category] }}
                    />
                  ) : null,
                )}
              </div>
              <div className="support-queue-counts">
                <div aria-label={`${queue.queue} by status`}>
                  {[...queue.statuses]
                    .sort(
                      (a, b) =>
                        order(queue.queue, a.status) - order(queue.queue, b.status),
                    )
                    .map((entry) => (
                    <button
                      key={entry.status}
                      onClick={() =>
                        openTickets({ queue: queue.queue, status: entry.status })
                      }
                    >
                      <span>{statusName(desk, queue.queue, entry.status)}</span>
                      <strong>{entry.tickets}</strong>
                    </button>
                  ))}
                </div>
                <div aria-label={`${queue.queue} by SLA`}>
                  {(Object.keys(slaLabels) as (keyof typeof slaLabels)[]).map(
                    (state) => (
                      <button
                        key={state}
                        className={`support-sla-count ${state}`}
                        disabled={!queue.sla[state]}
                        onClick={() =>
                          openTickets({ queue: queue.queue, sla: state })
                        }
                      >
                        <span>{slaLabels[state]}</span>
                        <strong>{queue.sla[state]}</strong>
                      </button>
                    ),
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
