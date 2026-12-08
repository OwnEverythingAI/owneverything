import { useEffect, useState } from "react";
import type { ActionClient } from "@owneverything/core/web";
import { SupportDeskState } from "@owneverything/contracts";
import { defaultDesk, type Desk } from "./desk-model.ts";
import { slaState } from "./sla.ts";
import { demoDesk, errorText, type Ticket } from "./web-data.ts";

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

/** Wall-clock countdown to a business-hour due time. */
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
          className={`support-sla ${breachedRecord ? "missed" : "met"}`}
          title="Stored SLA outcome; clocks stop when a ticket is resolved or closed"
        >
          {breachedRecord ? "Missed" : "Met"}
        </span>
      );
    return (
      <span className="support-sla none" title="No SLA policy applies">
        —
      </span>
    );
  }
  if (state === "paused")
    return (
      <span
        className="support-sla paused"
        title="Pending statuses pause SLA clocks; the paused business time extends due times"
      >
        Paused
      </span>
    );
  const dueMs = target ? new Date(target.due).getTime() - now.getTime() : 0;
  const title = target
    ? `${target.label} due ${target.due.slice(0, 16).replace("T", " ")} UTC · business hours, no holidays`
    : "A target was breached";
  if (state === "breached")
    return (
      <span className="support-sla breached" title={title}>
        {target && dueMs < 0 ? `Breached ${duration(dueMs)} ago` : "Breached"}
      </span>
    );
  return (
    <span className={`support-sla ${state}`} title={title}>
      Due in {duration(dueMs)}
    </span>
  );
}
