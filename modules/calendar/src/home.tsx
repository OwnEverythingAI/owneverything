import { useEffect, useState } from "react";
import { EventRangeResult } from "@owneverything/contracts";
import { errorText, type ModulePageProps } from "@owneverything/core/web";
import {
  dayStart,
  format,
  localDay,
  occurrenceRecordId,
  onDay,
  responseLabels,
  responseTones,
  shiftDay,
  whenLabel,
  type Occurrence,
} from "./web-shared.ts";
import { Owen } from "@owneverything/ui";

/** How many upcoming events the Home view lists after today's. */
const UPCOMING = 20;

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
    return <p className="module-empty">Calendar access is not available for this role.</p>;
  if (error)
    return (
      <p className="notice danger" role="alert">
        {error}
      </p>
    );
  if (!items)
    return (
      <p className="module-status" role="status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading calendar…
      </p>
    );
  const today = localDay(new Date(now));
  const current = items.filter((o) => Date.parse(o.end) > now);
  const todays = current.filter((o) => onDay(o, today));
  const upcoming = current.filter((o) => !onDay(o, today));
  const unanswered = new Set(
    current.filter((o) => o.myResponse === "needs_action").map((o) => o.eventId),
  ).size;
  const rows = [...todays, ...upcoming.slice(0, UPCOMING)];
  return (
    <div className="calendar-home">
      <div className="tab-summary">
        <p>
          {todays.length ? `${todays.length} today` : "Nothing else today"} · {upcoming.length} in
          the next 7 days
          {unanswered > 0 &&
            ` · ${unanswered} ${unanswered === 1 ? "invitation awaits" : "invitations await"} your answer`}
        </p>
        <a className="button-link" href="/calendar">
          Open calendar
        </a>
      </div>
      {rows.length > 0 ? (
        <div className="table-scroll">
          <table className="list-table">
            <thead>
              <tr>
                <th>Event</th>
                <th className="col-secondary">When</th>
                <th className="col-optional">Where</th>
                <th>Your response</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((o) => {
                const day = o.allDay ? o.startDate : localDay(new Date(o.start));
                const dateTime = o.allDay ? o.startDate : o.start;
                const date = onDay(o, today)
                  ? "Today"
                  : format.day(day, { weekday: "short", month: "short", day: "numeric" });
                return (
                  <tr key={`${o.eventId}:${o.occurrenceDate}`}>
                    <td className="calendar-home-event">
                      <button
                        type="button"
                        className="record-link"
                        disabled={!records}
                        onClick={() =>
                          records?.open({ module: "calendar", type: "event", id: occurrenceRecordId(o) })
                        }
                      >
                        <span>{o.title}</span>
                        {/* A narrow list has no When column: the time sits under the name, and its hours wrap under the date when they must. */}
                        <small>
                          <time dateTime={dateTime}>
                            <span>{date} ·</span> <span>{whenLabel(o)}</span>
                          </time>
                        </small>
                      </button>
                    </td>
                    <td className="col-secondary">
                      <time dateTime={dateTime}>
                        {date} · {whenLabel(o)}
                      </time>
                    </td>
                    <td className="col-optional muted">{o.location}</td>
                    <td>
                      {o.myResponse && (
                        <span className={`badge${responseTones[o.myResponse]}`}>
                          {responseLabels[o.myResponse]}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="module-empty">No events today or in the next 7 days.</p>
      )}
      {upcoming.length > UPCOMING && (
        <p className="record-caption">
          Showing the first {UPCOMING} upcoming events. Open the calendar for the rest.
        </p>
      )}
    </div>
  );
}
