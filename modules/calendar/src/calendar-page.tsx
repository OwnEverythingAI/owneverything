import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CalendarList, EventRangeResult } from "@owneverything/contracts";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { EventForm } from "./event-form.tsx";
import { CalendarSettings } from "./settings.tsx";
import {
  CalendarViewState,
  coveredDays,
  dayStart,
  errorText,
  format,
  localDay,
  occurrenceRecordId,
  onDay,
  rangeLabel,
  responseLabels,
  shiftDay,
  step,
  viewDays,
  whenLabel,
  type Calendar,
  type Occurrence,
  type View,
} from "./web-shared.ts";

const HOUR_PX = 44;
const views: [View, string, string][] = [
  ["month", "Month", "m"],
  ["week", "Week", "w"],
  ["agenda", "Agenda", "a"],
];

export function CalendarPage(props: ModulePageProps) {
  if (!props.actions)
    return (
      <section className="module-page calendar-page" aria-labelledby="calendar-title">
        <div className="page-heading">
          <div>
            <h1 id="calendar-title">Calendar</h1>
            <p>Shared and personal calendars with events and attendance.</p>
          </div>
        </div>
        <p>Sign in to use the calendar. This preview contains no calendar data.</p>
      </section>
    );
  return <LiveCalendar {...props} actions={props.actions} />;
}

/** Reads and replaces view state through the host's URL adapter, or locally when absent. */
function useCalendarView(viewState: ModulePageProps["viewState"]) {
  const [local, setLocal] = useState<Record<string, unknown>>({});
  const raw = viewState?.value ?? local;
  const parsed = CalendarViewState.parse(raw);
  const replace = useCallback(
    (next: { view: View; anchor: string; hidden: string[] }) => {
      const value = {
        view: next.view,
        anchor: next.anchor,
        ...(next.hidden.length ? { hidden: next.hidden } : {}),
      };
      if (viewState) viewState.replace(value);
      else setLocal(value);
    },
    [viewState],
  );
  return { parsed, replace };
}

function LiveCalendar({
  actions,
  records,
  viewState,
  confirm,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  // Local dates differ between server and browser; render the grid after mount.
  const [today, setToday] = useState("");
  useEffect(() => setToday(localDay()), []);
  const { parsed, replace } = useCalendarView(viewState);
  const view = parsed.view;
  const anchor = parsed.anchor ?? today;
  const hidden = parsed.hidden;
  const go = useCallback(
    (next: Partial<{ view: View; anchor: string; hidden: string[] }>) =>
      replace({ view, anchor, hidden, ...next }),
    [replace, view, anchor, hidden],
  );
  const [calendars, setCalendars] = useState<Calendar[] | null>(null);
  const [listRevision, setListRevision] = useState(0);
  const [occurrences, setOccurrences] = useState<Occurrence[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [creating, setCreating] = useState<string | null>(null);
  const [settingsFor, setSettingsFor] = useState<string | null>(null);
  const createDialog = useRef<HTMLDialogElement>(null);
  const settingsDialog = useRef<HTMLDialogElement>(null);
  const ensured = useRef(false);
  const canRead = actions.permissions.includes("calendar:read");
  const canWrite = actions.permissions.includes("calendar:write");

  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    async function load() {
      let list = CalendarList.parse(await actions.execute("calendar.calendar.list", {}));
      if (canWrite && !ensured.current && (!list.hasTeamCalendar || !list.hasPersonalCalendar)) {
        ensured.current = true;
        await actions.execute("calendar.calendar.ensure", {}, crypto.randomUUID());
        list = CalendarList.parse(await actions.execute("calendar.calendar.list", {}));
      }
      if (!cancelled) setCalendars(list.calendars);
    }
    void load().catch((cause) => {
      if (!cancelled) {
        setCalendars([]);
        setError(errorText(cause));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [actions, canRead, canWrite, listRevision]);

  const days = useMemo(() => (anchor ? viewDays(view, anchor) : []), [view, anchor]);
  const hiddenKey = hidden.join(",");
  const epoch = useRef(0);
  useEffect(() => {
    if (!calendars || !days.length) return;
    const current = ++epoch.current;
    setLoading(true);
    setError("");
    const visible = calendars.filter((c) => !hidden.includes(c.id)).map((c) => c.id);
    void actions
      .execute("calendar.event.range", {
        from: dayStart(days[0]!).toISOString(),
        to: dayStart(shiftDay(days.at(-1)!, 1)).toISOString(),
        ...(hidden.length ? { calendarIds: visible } : {}),
      })
      .then((value) => {
        if (current !== epoch.current) return;
        const result = EventRangeResult.parse(value);
        setOccurrences(result.occurrences);
        setTruncated(result.truncated);
      })
      .catch((cause) => {
        if (current === epoch.current) {
          setOccurrences([]);
          setError(errorText(cause));
        }
      })
      .finally(() => {
        if (current === epoch.current) setLoading(false);
      });
  }, [actions, calendars, days, hiddenKey, revision, records?.revision]);

  // Keyboard navigation: t today, n/p next/previous, m/w/a views.
  useEffect(() => {
    if (!anchor) return;
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']") ||
        document.querySelector("dialog[open]")
      )
        return;
      const key = event.key.toLowerCase();
      const chosen = views.find(([, , shortcut]) => shortcut === key);
      if (chosen) go({ view: chosen[0] });
      else if (key === "t") go({ anchor: localDay() });
      else if (key === "n") go({ anchor: step(view, anchor, 1) });
      else if (key === "p") go({ anchor: step(view, anchor, -1) });
      else return;
      event.preventDefault();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, view, anchor]);

  const colorOf = useMemo(() => {
    const map = new Map((calendars ?? []).map((c) => [c.id, c.color]));
    return (o: Occurrence) => (o.invitation ? "slate" : (map.get(o.calendarId) ?? "slate"));
  }, [calendars]);
  const nameOf = useCallback(
    (o: Occurrence) =>
      o.invitation
        ? "Invitation"
        : (calendars?.find((c) => c.id === o.calendarId)?.name ?? "Calendar"),
    [calendars],
  );
  const open = (o: Occurrence) =>
    records?.open({ module: "calendar", type: "event", id: occurrenceRecordId(o) });

  if (!canRead) return <p>Your role does not include calendar access.</p>;
  const chip = (o: Occurrence, compact = false) => (
    <button
      key={`${o.eventId}:${o.occurrenceDate}`}
      className={`calendar-chip calendar-color-${colorOf(o)}${o.invitation ? " invitation" : ""}${o.myResponse === "declined" ? " declined" : ""}${o.myResponse === "needs_action" ? " unanswered" : ""}${o.allDay ? " all-day" : ""}`}
      disabled={!records}
      aria-label={`${o.title}, ${whenLabel(o)}, ${nameOf(o)}${o.myResponse ? `, ${responseLabels[o.myResponse]}` : ""}`}
      onClick={() => open(o)}
    >
      {!o.allDay && <time dateTime={o.start}>{format.time(o.start)}</time>}
      <span>{o.title}</span>
      {!compact && o.location && <small>{o.location}</small>}
    </button>
  );

  return (
    <section className="module-page calendar-page" aria-labelledby="calendar-title">
      <div className="page-heading">
        <div>
          <h1 id="calendar-title">Calendar</h1>
          <p>
            The team calendar and personal calendars, shown in your time zone. No external calendar
            sync.
          </p>
        </div>
        <div className="calendar-heading-actions">
          <button
            disabled={!calendars?.length}
            onClick={() => {
              setSettingsFor(calendars?.[0]?.id ?? null);
              settingsDialog.current?.showModal();
            }}
          >
            Calendar settings
          </button>
          {canWrite && (
            <button
              className="primary"
              disabled={!calendars?.some((c) => c.access !== "view")}
              onClick={() => {
                setCreating(
                  today >= days[0]! && today <= days.at(-1)!
                    ? today
                    : view === "month"
                      ? `${anchor.slice(0, 7)}-01`
                      : days[0]!,
                );
                createDialog.current?.showModal();
              }}
            >
              New event
            </button>
          )}
        </div>
      </div>
      {!anchor || !calendars ? (
        <p role="status">Loading calendar…</p>
      ) : (
        <>
          <div className="calendar-toolbar">
            <div className="calendar-nav">
              <button aria-label="Previous period" title="Previous (p)" onClick={() => go({ anchor: step(view, anchor, -1) })}>
                ←
              </button>
              <button title="Today (t)" onClick={() => go({ anchor: localDay() })}>
                Today
              </button>
              <button aria-label="Next period" title="Next (n)" onClick={() => go({ anchor: step(view, anchor, 1) })}>
                →
              </button>
              <h2 className="calendar-range" aria-live="polite">
                {rangeLabel(view, anchor)}
              </h2>
            </div>
            <div className="view-tabs" role="group" aria-label="Calendar view">
              {views.map(([value, label, key]) => (
                <button
                  key={value}
                  className={`view-tab${view === value ? " active" : ""}`}
                  aria-pressed={view === value}
                  title={`${label} (${key})`}
                  onClick={() => go({ view: value })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="calendar-filters" role="group" aria-label="Calendars shown">
            {calendars.map((c) => (
              <label key={c.id} className={`calendar-filter calendar-color-${c.color}`}>
                <input
                  type="checkbox"
                  checked={!hidden.includes(c.id)}
                  onChange={(e) =>
                    go({
                      hidden: e.target.checked ? hidden.filter((id) => id !== c.id) : [...hidden, c.id],
                    })
                  }
                />
                <span>
                  {c.name}
                  {c.kind === "personal" && c.access !== "owner" && <small> · shared</small>}
                </span>
              </label>
            ))}
            <span className="calendar-shortcuts" aria-hidden="true">
              <kbd>t</kbd> today · <kbd>n</kbd>/<kbd>p</kbd> move · <kbd>m</kbd> <kbd>w</kbd> <kbd>a</kbd> views
            </span>
          </div>
          {error && <p role="alert">{error}</p>}
          {truncated && (
            <p className="record-caption" role="status">
              Too many events to show at once; narrow the view or hide a calendar.
            </p>
          )}
          <div aria-busy={loading} className="calendar-surface">
            {view === "month" && (
              <MonthView
                days={days}
                anchor={anchor}
                today={today}
                occurrences={occurrences}
                chip={chip}
                onDay={(day) => go({ view: "week", anchor: day })}
                onMore={(day) => go({ view: "agenda", anchor: day })}
              />
            )}
            {view === "week" && (
              <WeekView days={days} today={today} occurrences={occurrences} chip={chip} colorOf={colorOf} open={open} nameOf={nameOf} />
            )}
            {view === "agenda" && (
              <AgendaView days={days} today={today} occurrences={occurrences} chip={chip} loading={loading} />
            )}
          </div>
        </>
      )}
      <Dialog
        ref={createDialog}
        aria-labelledby="calendar-create-title"
        onClose={() => setCreating(null)}
      >
        {creating !== null && calendars && (
          <div>
            <h2 id="calendar-create-title">New event</h2>
            <p className="record-caption">Saved to the selected calendar. Attendees see it on their own calendar.</p>
            <EventForm
              key={creating}
              actions={actions}
              calendars={calendars}
              event={null}
              day={creating}
              onCancel={() => createDialog.current?.close()}
              onSaved={(result) => {
                createDialog.current?.close();
                setRevision((n) => n + 1);
                records?.open({ module: "calendar", type: "event", id: result.id });
              }}
            />
          </div>
        )}
      </Dialog>
      <Dialog
        ref={settingsDialog}
        aria-labelledby="calendar-settings-title"
        onClose={() => setSettingsFor(null)}
      >
        {settingsFor !== null && calendars && (
          <CalendarSettings
            actions={actions}
            calendars={calendars}
            initialId={settingsFor}
            confirm={confirm}
            onChanged={() => setListRevision((n) => n + 1)}
            onClose={() => settingsDialog.current?.close()}
          />
        )}
      </Dialog>
    </section>
  );
}

const weekdayHeadings = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function MonthView({
  days,
  anchor,
  today,
  occurrences,
  chip,
  onDay: openDay,
  onMore,
}: {
  days: string[];
  anchor: string;
  today: string;
  occurrences: Occurrence[];
  chip(o: Occurrence, compact?: boolean): ReactNode;
  onDay(day: string): void;
  onMore(day: string): void;
}) {
  const month = anchor.slice(0, 7);
  return (
    <div className="calendar-month">
      <div className="calendar-weekdays" aria-hidden="true">
        {weekdayHeadings.map((d) => (
          <span key={d}>{d}</span>
        ))}
      </div>
      <div className="calendar-month-grid" role="grid" aria-label={`Events in ${format.day(anchor, { month: "long", year: "numeric" })}`}>
        {Array.from({ length: 6 }, (_, week) => (
          <div role="row" key={week} className="calendar-month-row">
            {days.slice(week * 7, week * 7 + 7).map((day) => {
              const items = occurrences
                .filter((o) => onDay(o, day))
                .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start));
              const shown = items.slice(0, 3);
              return (
                <div
                  role="gridcell"
                  key={day}
                  className={`calendar-day${day.startsWith(month) ? "" : " outside"}${day === today ? " today" : ""}`}
                  aria-label={`${format.day(day, { weekday: "long", month: "long", day: "numeric" })}: ${items.length} events`}
                >
                  <button
                    className="calendar-day-number"
                    aria-label={`Show the week of ${format.day(day, { month: "long", day: "numeric" })}`}
                    aria-current={day === today ? "date" : undefined}
                    onClick={() => openDay(day)}
                  >
                    <time dateTime={day}>{Number(day.slice(8))}</time>
                  </button>
                  {shown.map((o) => chip(o, true))}
                  {items.length > shown.length && (
                    <button className="calendar-more" onClick={() => onMore(day)}>
                      +{items.length - shown.length} more
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Lays out overlapping timed events side by side. */
function lanes(items: { start: number; end: number }[]) {
  const order = items.map((item, index) => ({ ...item, index })).sort((a, b) => a.start - b.start || b.end - a.end);
  const result = new Array<{ lane: number; lanes: number }>(items.length);
  let group: typeof order = [];
  let groupEnd = -Infinity;
  let laneEnds: number[] = [];
  const flush = () => {
    for (const item of group) result[item.index]!.lanes = laneEnds.length;
    group = [];
    laneEnds = [];
  };
  for (const item of order) {
    if (item.start >= groupEnd) {
      flush();
      groupEnd = -Infinity;
    }
    let lane = laneEnds.findIndex((end) => end <= item.start);
    if (lane === -1) lane = laneEnds.push(item.end) - 1;
    else laneEnds[lane] = item.end;
    result[item.index] = { lane, lanes: 1 };
    group.push(item);
    groupEnd = Math.max(groupEnd, item.end);
  }
  flush();
  return result;
}

function WeekView({
  days,
  today,
  occurrences,
  chip,
  colorOf,
  open,
  nameOf,
}: {
  days: string[];
  today: string;
  occurrences: Occurrence[];
  chip(o: Occurrence, compact?: boolean): ReactNode;
  colorOf(o: Occurrence): string;
  open(o: Occurrence): void;
  nameOf(o: Occurrence): string;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 7 * HOUR_PX;
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const allDay = occurrences.filter((o) => o.allDay || coveredDays(o).first !== coveredDays(o).last);
  const timed = occurrences.filter((o) => !allDay.includes(o));
  return (
    <div className="calendar-week">
      <div className="calendar-week-head" role="row">
        <span aria-hidden="true" />
        {days.map((day) => (
          <div key={day} role="columnheader" className={day === today ? "today" : undefined} aria-current={day === today ? "date" : undefined}>
            <small>{format.day(day, { weekday: "short" })}</small>
            <time dateTime={day}>{Number(day.slice(8))}</time>
          </div>
        ))}
      </div>
      <div className="calendar-week-allday" aria-label="All-day and multi-day events">
        <span className="calendar-hour-label">All day</span>
        {days.map((day) => (
          <div key={day}>{allDay.filter((o) => onDay(o, day)).map((o) => chip(o, true))}</div>
        ))}
      </div>
      <div className="calendar-week-scroll" ref={scroller}>
        <div className="calendar-week-grid" style={{ height: 24 * HOUR_PX }}>
          <div className="calendar-hours" aria-hidden="true">
            {Array.from({ length: 24 }, (_, hour) => (
              <span key={hour} style={{ top: hour * HOUR_PX }}>
                {hour === 0 ? "" : new Intl.DateTimeFormat(undefined, { hour: "numeric" }).format(new Date(2000, 0, 1, hour))}
              </span>
            ))}
          </div>
          {days.map((day) => {
            const start = dayStart(day).getTime();
            const end = dayStart(shiftDay(day, 1)).getTime();
            const items = timed
              .filter((o) => Date.parse(o.start) < end && Date.parse(o.end) > start)
              .map((o) => ({
                o,
                start: Math.max(Date.parse(o.start), start),
                end: Math.min(Math.max(Date.parse(o.end), Date.parse(o.start) + 15 * 60_000), end),
              }));
            const layout = lanes(items);
            const minutes = (now.getTime() - start) / 60_000;
            return (
              <div key={day} className={`calendar-week-day${day === today ? " today" : ""}`} aria-label={format.day(day, { weekday: "long", month: "long", day: "numeric" })} role="group">
                {items.map(({ o, start: s, end: e }, index) => {
                  const place = layout[index]!;
                  const top = ((s - start) / 3_600_000) * HOUR_PX;
                  const height = Math.max(((e - s) / 3_600_000) * HOUR_PX, 18);
                  return (
                    <button
                      key={`${o.eventId}:${o.occurrenceDate}`}
                      className={`calendar-block calendar-color-${colorOf(o)}${o.invitation ? " invitation" : ""}${o.myResponse === "declined" ? " declined" : ""}${o.myResponse === "needs_action" ? " unanswered" : ""}`}
                      style={{
                        top,
                        height,
                        left: `calc(${(place.lane / place.lanes) * 100}% + 2px)`,
                        width: `calc(${100 / place.lanes}% - 4px)`,
                      }}
                      aria-label={`${o.title}, ${whenLabel(o)}, ${nameOf(o)}${o.myResponse ? `, ${responseLabels[o.myResponse]}` : ""}`}
                      onClick={() => open(o)}
                    >
                      <strong>{o.title}</strong>
                      {height > 30 && <time dateTime={o.start}>{whenLabel(o)}</time>}
                      {height > 48 && o.location && <small>{o.location}</small>}
                    </button>
                  );
                })}
                {day === today && minutes >= 0 && minutes < 1440 && (
                  <span className="calendar-now" style={{ top: (minutes / 60) * HOUR_PX }} aria-hidden="true" />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function AgendaView({
  days,
  today,
  occurrences,
  chip,
  loading,
}: {
  days: string[];
  today: string;
  occurrences: Occurrence[];
  chip(o: Occurrence, compact?: boolean): ReactNode;
  loading: boolean;
}) {
  const groups = days
    .map((day) => ({ day, items: occurrences.filter((o) => onDay(o, day)) }))
    .filter((g) => g.items.length);
  if (!groups.length && !loading)
    return <p className="empty-message">No events in the next {days.length} days.</p>;
  return (
    <ol className="calendar-agenda" aria-label="Agenda">
      {groups.map(({ day, items }) => (
        <li key={day} className={day === today ? "today" : undefined}>
          <h3>
            <time dateTime={day}>
              <span>{format.day(day, { weekday: "short" })}</span>
              <strong>{Number(day.slice(8))}</strong>
              <small>{format.day(day, { month: "short" })}</small>
            </time>
          </h3>
          <div>{items.map((o) => chip(o))}</div>
        </li>
      ))}
    </ol>
  );
}
