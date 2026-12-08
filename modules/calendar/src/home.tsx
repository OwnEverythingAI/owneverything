import { useEffect, useState } from "react";
import { EventRangeResult } from "@owneverything/contracts";
import type { ModulePageProps } from "@owneverything/core/web";
import {
  dayStart,
  errorText,
  format,
  localDay,
  occurrenceRecordId,
  onDay,
  responseLabels,
  shiftDay,
  whenLabel,
  type Occurrence,
} from "./web-shared.ts";

export function CalendarHome({ actions, records }: ModulePageProps) {
  const [items, setItems] = useState<Occurrence[] | null>(null);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const allowed = Boolean(actions?.permissions.includes("calendar:read"));
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!actions || !allowed) return;
    let cancelled = false;
    const today = localDay();
    void actions
      .execute("calendar.event.range", {
        from: dayStart(today).toISOString(),
        to: dayStart(shiftDay(today, 8)).toISOString(),
      })
      .then((value) => {
        if (!cancelled) setItems(EventRangeResult.parse(value).occurrences);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, allowed, records?.revision]);
  if (!allowed)
    return <p className="record-caption">Calendar access is not available for this role.</p>;
  if (error) return <p role="alert">{error}</p>;
  if (!items) return <p role="status">Loading calendar…</p>;
  const today = localDay(new Date(now));
  const current = items.filter((o) => Date.parse(o.end) > now);
  const todays = current.filter((o) => onDay(o, today));
  const upcoming = current.filter((o) => !onDay(o, today));
  const unanswered = new Set(
    current.filter((o) => o.myResponse === "needs_action").map((o) => o.eventId),
  ).size;
  const row = (o: Occurrence, withDay = false) => (
    <li key={`${o.eventId}:${o.occurrenceDate}`}>
      <button
        className="calendar-home-row"
        disabled={!records}
        onClick={() =>
          records?.open({ module: "calendar", type: "event", id: occurrenceRecordId(o) })
        }
      >
        <span className="calendar-home-when">
          {withDay && (
            <small>
              {format.day(o.allDay ? o.startDate : localDay(new Date(o.start)), {
                weekday: "short",
                month: "short",
                day: "numeric",
              })}
            </small>
          )}
          {whenLabel(o)}
        </span>
        <strong>{o.title}</strong>
        {o.myResponse && (
          <small className={`calendar-response calendar-response-${o.myResponse}`}>
            {responseLabels[o.myResponse]}
          </small>
        )}
      </button>
    </li>
  );
  return (
    <div className="calendar-home">
      <section aria-labelledby="calendar-today">
        <h2 id="calendar-today">Today</h2>
        {todays.length ? (
          <ul>{todays.map((o) => row(o))}</ul>
        ) : (
          <p className="empty-message">Nothing else scheduled today.</p>
        )}
      </section>
      <section aria-labelledby="calendar-upcoming">
        <h2 id="calendar-upcoming">Next 7 days</h2>
        {upcoming.length ? (
          <ul>{upcoming.slice(0, 20).map((o) => row(o, true))}</ul>
        ) : (
          <p className="empty-message">No upcoming events.</p>
        )}
      </section>
      <p className="record-caption">
        {unanswered > 0
          ? `${unanswered} ${unanswered === 1 ? "invitation awaits" : "invitations await"} your answer. `
          : ""}
        Reminders appear in your Inbox; there are no email or push
        notifications.{" "}
        <a href="/calendar">Open the calendar</a>
      </p>
    </div>
  );
}
