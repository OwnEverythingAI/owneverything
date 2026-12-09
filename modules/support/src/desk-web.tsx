import { useEffect, useState } from "react";
import {
  errorText,
  formatDateTime,
  type ActionClient,
} from "@owneverything/core/web";
import { SupportDeskState } from "@owneverything/contracts";
import {
  categoryLabels,
  defaultDesk,
  statusName,
  type Desk,
} from "./desk-model.ts";
import { slaState } from "./sla.ts";
import { demoDesk, priorities, type Ticket } from "./web-data.ts";

/** The effective desk configuration; the fictional demo desk without a workspace. */
export function useDesk(actions: ActionClient | undefined, revision = 0) {
  const [desk, setDesk] = useState<Desk>(actions ? defaultDesk : demoDesk);
  const [ready, setReady] = useState(!actions);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    void actions
      .execute("support.desk.get", {})
      .then((result) => {
        if (cancelled) return;
        setDesk(SupportDeskState.parse(result).configuration);
        setReady(true);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, revision]);
  return { desk, ready, error };
}

/** The desk configuration for one lookup outside the page; null when it cannot be read. */
export async function loadDesk(actions: ActionClient) {
  try {
    return SupportDeskState.parse(await actions.execute("support.desk.get", {}))
      .configuration;
  } catch {
    return null;
  }
}

/** One line for a ticket shown outside Support: its status name, then its priority. */
export function ticketSummary(desk: Desk | null, ticket: Ticket) {
  const status = desk
    ? statusName(desk, ticket.queue, ticket.status)
    : categoryLabels[ticket.statusCategory];
  return `${status} · ${priorities[ticket.priority]} priority`;
}

/** A clock that re-renders SLA countdowns once a minute. */
export function useNow(intervalMs = 60_000) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function duration(ms: number) {
  const minutes = Math.max(1, Math.round(Math.abs(ms) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  return `${Math.round(hours / 24)}d`;
}

/** The next active SLA target, for list badges. */
export function nextTarget(ticket: Ticket) {
  const { sla } = ticket;
  const targets = [
    !sla.firstRespondedAt && sla.firstResponseDueAt
      ? { label: "First response", due: sla.firstResponseDueAt }
      : null,
    sla.resolutionDueAt ? { label: "Resolution", due: sla.resolutionDueAt } : null,
  ].filter((value): value is { label: string; due: string } => value !== null);
  return targets.sort((a, b) => a.due.localeCompare(b.due))[0] ?? null;
}

/**
 * SLA state as a badge. Tone carries the risk: breached and missed are
 * danger, due within the hour is a warning, everything else is neutral. The
 * countdown is wall-clock time to a business-hour due time.
 */
export function SlaBadge({ ticket, now }: { ticket: Ticket; now: Date }) {
  const state = slaState(ticket, now);
  const target = nextTarget(ticket);
  const breachedRecord =
    ticket.sla.firstResponseBreachedAt ?? ticket.sla.resolutionBreachedAt;
  if (state === "none") {
    if (
      ticket.sla.policy &&
      (ticket.statusCategory === "resolved" || ticket.statusCategory === "closed")
    )
      return (
        <span
          className={`badge support-sla${breachedRecord ? " danger" : ""}`}
          title="Stored SLA outcome. Clocks stop when a ticket is resolved or closed."
        >
          {breachedRecord ? "Missed" : "Met"}
        </span>
      );
    return <span title="No SLA policy applies">—</span>;
  }
  if (state === "paused")
    return (
      <span
        className="badge support-sla"
        title="Pending statuses pause SLA clocks. The paused business time extends due times."
      >
        Paused
      </span>
    );
  const dueMs = target ? new Date(target.due).getTime() - now.getTime() : 0;
  const title = target
    ? `${target.label} due ${formatDateTime(target.due)}. Business hours, no holidays.`
    : "A target was breached";
  if (state === "breached")
    return (
      <span className="badge danger support-sla" title={title}>
        {target && dueMs < 0 ? `Breached ${duration(dueMs)} ago` : "Breached"}
      </span>
    );
  return (
    <span
      className={`badge support-sla${state === "due_soon" ? " warn" : ""}`}
      title={title}
    >
      Due in {duration(dueMs)}
    </span>
  );
}

/**
 * The shared status dot for each ticket category: hollow while new, half
 * filled while open, dashed while pending, solid once resolved or closed.
 */
const categoryDot = {
  new: "unstarted",
  open: "started",
  pending: "backlog",
  resolved: "completed",
  closed: "cancelled",
} as const;

/** A workflow status: the dot for its category, then its name. */
export function StatusLabel({
  category,
  name,
}: {
  category: Ticket["statusCategory"] | undefined;
  name: string;
}) {
  return (
    <span className="support-status">
      <span
        className={`status-dot${category ? ` status-category-${categoryDot[category]}` : ""}`}
        aria-hidden="true"
      />
      {name}
    </span>
  );
}

const priorityBars = { low: 1, normal: 2, high: 3, urgent: 3 } as const;

/** The shared priority glyph: bars for low to high, a mark for urgent. */
export function PriorityIcon({ priority }: { priority: Ticket["priority"] }) {
  const label = `${priorities[priority]} priority`;
  return (
    <span
      className={`priority-icon priority-${priority}`}
      role="img"
      aria-label={label}
      title={label}
    >
      {priority === "urgent"
        ? "!"
        : [1, 2, 3].map((bar) => (
            <i key={bar} className={bar <= priorityBars[priority] ? "on" : ""} />
          ))}
    </span>
  );
}
