import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from "react";
import { CalendarList, EventRangeResult } from "@owneverything/contracts";
import {
  errorText,
  formatDay,
  type ActionClient,
  type ModulePageProps,
} from "@owneverything/core/web";
import { CalendarBlank } from "@phosphor-icons/react/CalendarBlank";
import { CalendarDots } from "@phosphor-icons/react/CalendarDots";
import { CalendarX } from "@phosphor-icons/react/CalendarX";
import { CaretLeft } from "@phosphor-icons/react/CaretLeft";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import { EyeSlash } from "@phosphor-icons/react/EyeSlash";
import { GearSix } from "@phosphor-icons/react/GearSix";
import { Plus } from "@phosphor-icons/react/Plus";
import { Warning } from "@phosphor-icons/react/Warning";
import { EventForm } from "./event-form.tsx";
import { CalendarSettings } from "./settings.tsx";
import {
  browserTimeZone,
  CalendarViewState,
  coveredDays,
  dayStart,
  format,
  localDay,
  occurrenceRecordId,
  onDay,
  rangeLabel,
  responseLabels,
  responseTones,
  shiftDay,
  step,
  viewDays,
  whenLabel,
  type Calendar,
  type Occurrence,
  type View,
} from "./web-shared.ts";
import { Owen } from "@owneverything/ui";

/** One hour of the week timeline; calendar.css reads it as `--calendar-hour`. */
const HOUR_PX = 44;
/** The shortest block the week timeline draws: one line of text. */
const MIN_BLOCK_PX = 20;
/** The week's hour gutter (calendar.css). */
const GUTTER_PX = 56;
/** A month cell's day-number row and one event line, as calendar.css sizes them. */
const DAY_HEAD_PX = 30;
const EVENT_LINE_PX = 22;
const views: [View, string, string][] = [
  ["month", "Month", "m"],
  ["week", "Week", "w"],
  ["agenda", "Agenda", "a"],
];
const weekdayHeadings = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

type ViewValue = {
  view: View;
  anchor: string;
  hidden: string[];
  settings: string | undefined;
};
/** The shared props of every button that opens an event. */
type EventButton = (
  o: Occurrence,
  className: string,
) => ComponentProps<"button">;

export function CalendarPage(props: ModulePageProps) {
  if (!props.actions)
    return (
      <section className="module-page" aria-labelledby="calendar-title">
        <div className="page-heading">
          <div>
            <h1 id="calendar-title">Calendar</h1>
            <p>Shared and personal calendars with events and attendance.</p>
          </div>
        </div>
        <div className="empty-state">
          <CalendarDots size={20} aria-hidden="true" />
          <h2>Sign in to use the calendar</h2>
          <p>This preview contains no calendar data.</p>
        </div>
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
    (next: ViewValue) => {
      const value = {
        view: next.view,
        anchor: next.anchor,
        ...(next.hidden.length ? { hidden: next.hidden } : {}),
        ...(next.settings ? { settings: next.settings } : {}),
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
  navigation,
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
  const settings = parsed.settings;
  const go = useCallback(
    (next: Partial<ViewValue>) =>
      replace({ view, anchor, hidden, settings, ...next }),
    [replace, view, anchor, hidden, settings],
  );
  const [calendars, setCalendars] = useState<Calendar[] | null>(null);
  const [listRevision, setListRevision] = useState(0);
  const [occurrences, setOccurrences] = useState<Occurrence[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [creating, setCreating] = useState<string | null>(null);
  const createDialog = useRef<HTMLDialogElement>(null);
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
      if (!cancelled) setError(errorText(cause));
    });
    return () => {
      cancelled = true;
    };
  }, [actions, canRead, canWrite, listRevision]);

  const days = useMemo(() => (anchor ? viewDays(view, anchor) : []), [view, anchor]);
  const hiddenKey = hidden.join(",");
  const inSettings = Boolean(settings);
  /** The calendar the settings view shows: the one in the URL, or the first. */
  const configured = calendars?.find((c) => c.id === settings) ?? calendars?.[0];
  const allHidden = Boolean(calendars?.length && calendars.every((c) => hidden.includes(c.id)));
  const epoch = useRef(0);
  useEffect(() => {
    if (!calendars || !days.length || inSettings) return;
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
  }, [actions, calendars, days, hiddenKey, revision, records?.revision, inSettings]);

  // Keyboard navigation: t today, n/p next/previous, m/w/a views.
  useEffect(() => {
    if (!anchor || inSettings) return;
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          "input:not([type='checkbox']), textarea, select, [contenteditable=''], [contenteditable='true']",
        ) ||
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
  }, [go, view, anchor, inSettings]);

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

  if (!canRead)
    return (
      <section className="module-page" aria-labelledby="calendar-title">
        <header className="view-header">
          <div className="view-header-title">
            <h1 id="calendar-title">Calendar</h1>
          </div>
        </header>
        <div className="view-body">
          <div className="empty-state">
            <CalendarX size={20} aria-hidden="true" />
            <h2>No calendar access</h2>
            <p>Your role does not include calendar access. A workspace owner can change it.</p>
          </div>
        </div>
      </section>
    );

  const eventButton: EventButton = (o, className) => ({
    type: "button",
    className: `${className} calendar-color-${colorOf(o)}${o.invitation ? " invitation" : ""}${o.myResponse === "declined" ? " declined" : ""}${o.myResponse === "needs_action" ? " unanswered" : ""}`,
    disabled: !records,
    "aria-label": `${o.title}, ${whenLabel(o)}, ${nameOf(o)}${o.myResponse ? `, ${responseLabels[o.myResponse]}` : ""}`,
    onClick: () =>
      records?.open({ module: "calendar", type: "event", id: occurrenceRecordId(o) }),
  });
  const chip = (o: Occurrence) => (
    <button
      key={`${o.eventId}:${o.occurrenceDate}`}
      {...eventButton(o, `calendar-chip${o.allDay ? " all-day" : ""}`)}
    >
      {!o.allDay && <time dateTime={o.start}>{format.time(o.start)}</time>}
      <span>{o.title}</span>
    </button>
  );

  const nav = (
    <>
      <nav className="side-nav-group" aria-label="Calendar views">
        <button
          type="button"
          className="side-nav-item"
          aria-current={inSettings ? undefined : "page"}
          onClick={() => {
            go({ settings: undefined });
            navigation?.close();
          }}
        >
          <CalendarDots size={16} aria-hidden="true" />
          <span>Events</span>
        </button>
        <button
          type="button"
          className="side-nav-item"
          aria-current={inSettings ? "page" : undefined}
          disabled={!calendars?.length}
          onClick={() => {
            go({ settings: settings ?? calendars?.[0]?.id });
            navigation?.close();
          }}
        >
          <GearSix size={16} aria-hidden="true" />
          <span>Settings</span>
        </button>
      </nav>
      {/* On Events the calendars are toggles; in Settings they choose the calendar to set up. */}
      <div
        className="side-nav-group"
        role="group"
        aria-label={inSettings ? "Calendar settings" : "Calendars shown"}
      >
        <p className="side-nav-label">Calendars</p>
        {calendars?.map((c) => {
          const shared = c.kind === "personal" && c.access !== "owner";
          const title = shared ? `Shared by ${c.ownerName ?? "a former member"}` : undefined;
          if (inSettings)
            return (
              <button
                key={c.id}
                type="button"
                className={`side-nav-item calendar-color-${c.color}`}
                aria-current={c.id === configured?.id ? "true" : undefined}
                title={title}
                onClick={() => {
                  go({ settings: c.id });
                  navigation?.close();
                }}
              >
                <span className="calendar-dot" aria-hidden="true" />
                <span>{c.name}</span>
                {shared && <span className="side-nav-count">Shared</span>}
              </button>
            );
          return (
            <label
              key={c.id}
              className={`side-nav-item calendar-toggle calendar-color-${c.color}`}
              title={title}
            >
              <input
                type="checkbox"
                checked={!hidden.includes(c.id)}
                onChange={(e) =>
                  go({
                    hidden: e.target.checked ? hidden.filter((id) => id !== c.id) : [...hidden, c.id],
                  })
                }
              />
              <span>{c.name}</span>
              {shared && <span className="side-nav-count">Shared</span>}
            </label>
          );
        })}
        {calendars?.length === 0 && <p className="calendar-side-empty">No calendars yet</p>}
      </div>
    </>
  );
  const showAll = (
    <button type="button" className="quiet" onClick={() => go({ hidden: [] })}>
      Show all calendars
    </button>
  );
  const pending = error ? (
    <p className="notice danger" role="alert">
      <Warning size={16} aria-hidden="true" />
      <span>{error}</span>
      <button
        type="button"
        className="quiet"
        onClick={() => {
          setError("");
          setListRevision((n) => n + 1);
        }}
      >
        Retry
      </button>
    </p>
  ) : (
    <p className="module-status" role="status">
      <Owen state="spin" className="oe-owen-inline" />
      Loading calendar…
    </p>
  );

  return (
    <section className="module-page calendar-page" aria-label="Calendar">
      {navigation?.render(nav)}
      {inSettings ? (
        calendars ? (
          <CalendarSettings
            actions={actions}
            calendar={configured}
            confirm={confirm}
            onChanged={() => setListRevision((n) => n + 1)}
          />
        ) : (
          <>
            <header className="view-header">
              <div className="view-header-title">
                <h1>Settings</h1>
              </div>
            </header>
            {pending}
          </>
        )
      ) : (
        <>
          <header className="view-header">
            <div className="view-header-title">
              <h1 aria-live="polite">{anchor ? rangeLabel(view, anchor) : "Calendar"}</h1>
              <div className="calendar-nav">
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Previous period"
                  aria-keyshortcuts="p"
                  title="Previous (P)"
                  disabled={!anchor}
                  onClick={() => go({ anchor: step(view, anchor, -1) })}
                >
                  <CaretLeft size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Next period"
                  aria-keyshortcuts="n"
                  title="Next (N)"
                  disabled={!anchor}
                  onClick={() => go({ anchor: step(view, anchor, 1) })}
                >
                  <CaretRight size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="quiet"
                  aria-keyshortcuts="t"
                  title="Today (T)"
                  disabled={!anchor}
                  onClick={() => go({ anchor: localDay() })}
                >
                  Today
                </button>
              </div>
            </div>
            <div className="toolbar-actions">
              <div className="segmented" role="group" aria-label="Calendar view">
                {views.map(([value, label, key]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={view === value}
                    aria-keyshortcuts={key}
                    title={`${label} (${key.toUpperCase()})`}
                    onClick={() => go({ view: value })}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {canWrite && (
                <button
                  type="button"
                  className="primary"
                  disabled={!anchor || !calendars?.some((c) => c.access !== "view")}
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
                  <Plus size={14} weight="bold" aria-hidden="true" />
                  New event
                </button>
              )}
            </div>
          </header>
          {!anchor || !calendars ? (
            pending
          ) : (
            <>
              {error && (
                <p className="notice danger" role="alert">
                  <Warning size={16} aria-hidden="true" />
                  <span>{error}</span>
                  <button type="button" className="quiet" onClick={() => setRevision((n) => n + 1)}>
                    Retry
                  </button>
                </p>
              )}
              {truncated && (
                <p className="notice warn" role="status">
                  <Warning size={16} aria-hidden="true" />
                  <span>
                    Too many events to show at once. Choose a shorter view or hide a calendar.
                  </span>
                </p>
              )}
              {allHidden && view !== "agenda" && (
                <p className="notice" role="status">
                  <EyeSlash size={16} aria-hidden="true" />
                  <span>All calendars are hidden. Events you are invited to still appear.</span>
                  {showAll}
                </p>
              )}
              <div className="view-body calendar-surface" aria-busy={loading}>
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
                  <WeekView
                    days={days}
                    today={today}
                    occurrences={occurrences}
                    chip={chip}
                    eventButton={eventButton}
                  />
                )}
                {view === "agenda" && (
                  <AgendaView
                    days={days}
                    today={today}
                    occurrences={occurrences}
                    eventButton={eventButton}
                    nameOf={nameOf}
                    loading={loading}
                    showAll={allHidden ? showAll : null}
                  />
                )}
              </div>
              <div className="view-footer">
                <span>Times shown in {browserTimeZone()}</span>
                <span className="calendar-shortcuts keys-hint">
                  <span>
                    <kbd>T</kbd> today
                  </span>
                  <span>
                    <kbd>P</kbd> <kbd>N</kbd> previous, next
                  </span>
                  <span>
                    <kbd>M</kbd> <kbd>W</kbd> <kbd>A</kbd> month, week, agenda
                  </span>
                </span>
              </div>
            </>
          )}
        </>
      )}
      <Dialog
        ref={createDialog}
        className="record-dialog"
        aria-labelledby="calendar-create-title"
        onClose={() => setCreating(null)}
      >
        {creating !== null && calendars && (
          <EventForm
            key={creating}
            heading={
              <>
                <h2 id="calendar-create-title">New event</h2>
                <p>Saved to the calendar you choose. Members you invite see it on their own calendar.</p>
              </>
            }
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
        )}
      </Dialog>
    </section>
  );
}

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
  chip(o: Occurrence): ReactNode;
  onDay(day: string): void;
  onMore(day: string): void;
}) {
  const month = anchor.slice(0, 7);
  // The six week rows share the height; each day shows the event lines that fit.
  const grid = useRef<HTMLDivElement>(null);
  const [lines, setLines] = useState(3);
  useLayoutEffect(() => {
    const element = grid.current;
    if (!element) return;
    const measure = () =>
      setLines(
        Math.max(1, Math.floor((element.clientHeight / 6 - DAY_HEAD_PX) / EVENT_LINE_PX)),
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <div className="calendar-month">
      <div className="calendar-weekdays" aria-hidden="true">
        {weekdayHeadings.map((d) => (
          <span key={d}>{d}</span>
        ))}
      </div>
      <div
        ref={grid}
        className="calendar-month-grid"
        role="grid"
        aria-label={`Events in ${format.day(anchor, { month: "long", year: "numeric" })}`}
      >
        {Array.from({ length: 6 }, (_, week) => (
          <div role="row" key={week} className="calendar-month-row">
            {days.slice(week * 7, week * 7 + 7).map((day) => {
              const items = occurrences
                .filter((o) => onDay(o, day))
                .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start));
              const shown = items.length > lines ? items.slice(0, lines - 1) : items;
              return (
                <div
                  role="gridcell"
                  key={day}
                  className={`calendar-day${day.startsWith(month) ? "" : " outside"}${day === today ? " today" : ""}`}
                  aria-label={`${format.day(day, { weekday: "long", month: "long", day: "numeric" })}: ${items.length} ${items.length === 1 ? "event" : "events"}`}
                >
                  <button
                    type="button"
                    className="calendar-day-number"
                    aria-label={`Show the week of ${format.day(day, { month: "long", day: "numeric" })}`}
                    aria-current={day === today ? "date" : undefined}
                    onClick={() => openDay(day)}
                  >
                    <time dateTime={day}>{Number(day.slice(8))}</time>
                  </button>
                  {shown.map(chip)}
                  {items.length > shown.length && (
                    <button
                      type="button"
                      className="calendar-more"
                      aria-label={`${items.length - shown.length} more, show the agenda from ${format.day(day, { month: "long", day: "numeric" })}`}
                      title="Show the agenda from this day"
                      onClick={() => onMore(day)}
                    >
                      +{items.length - shown.length}
                      <span> more</span>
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
  eventButton,
}: {
  days: string[];
  today: string;
  occurrences: Occurrence[];
  chip(o: Occurrence): ReactNode;
  eventButton: EventButton;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    // Open at 7:00, with room for its label under the sticky headings.
    if (scroller.current) scroller.current.scrollTop = 7 * HOUR_PX - 12;
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  // Below 700px (calendar.css) the week scrolls sideways and shows as many whole days of at
  // least 640px / 7 as fit beside the hour gutter. The width is the scrollport's, without the
  // scrollbar, so no day is cut at either end of the scroll.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const size = () => {
      const width = element.clientWidth - GUTTER_PX;
      const fit = Math.min(7, Math.max(1, Math.floor(width / ((640 - GUTTER_PX) / 7))));
      element.style.setProperty("--calendar-day", `${width / fit}px`);
    };
    size();
    const observer = new ResizeObserver(size);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // A narrow screen scrolls the week sideways, a whole day at a time: start at today's column.
  useEffect(() => {
    const element = scroller.current;
    const columns = element?.querySelectorAll<HTMLElement>(".calendar-week-day");
    const column = columns?.[Math.max(days.indexOf(today), 0)];
    if (element && column) element.scrollLeft = column.offsetLeft - columns[0]!.offsetLeft;
  }, [today]);
  const allDay = occurrences.filter((o) => o.allDay || coveredDays(o).first !== coveredDays(o).last);
  const timed = occurrences.filter((o) => !allDay.includes(o));
  // A block is never shorter than one line, so lanes treat it as that long.
  const minimum = (MIN_BLOCK_PX / HOUR_PX) * 3_600_000;
  return (
    <div
      className="calendar-week"
      ref={scroller}
      style={{ "--calendar-hour": `${HOUR_PX}px` } as CSSProperties}
    >
      <div className="calendar-week-top">
        <div className="calendar-week-head">
          <span aria-hidden="true" />
          {days.map((day) => (
            <div key={day} className={day === today ? "today" : undefined} aria-current={day === today ? "date" : undefined}>
              <small>{format.day(day, { weekday: "short" })}</small>
              <time dateTime={day}>{Number(day.slice(8))}</time>
            </div>
          ))}
        </div>
        <div className="calendar-week-allday" role="group" aria-label="All-day and multi-day events">
          <span>All day</span>
          {days.map((day) => (
            <div key={day}>{allDay.filter((o) => onDay(o, day)).map(chip)}</div>
          ))}
        </div>
      </div>
      <div className="calendar-week-grid" style={{ height: 24 * HOUR_PX }}>
        <div className="calendar-hours" aria-hidden="true">
          {Array.from({ length: 23 }, (_, n) => (
            <span key={n} style={{ top: (n + 1) * HOUR_PX }}>
              {format.hour(n + 1)}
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
              end: Math.min(Math.max(Date.parse(o.end), Date.parse(o.start) + minimum), end),
            }));
          const layout = lanes(items);
          const minutes = (now.getTime() - start) / 60_000;
          return (
            <div key={day} className={`calendar-week-day${day === today ? " today" : ""}`} aria-label={format.day(day, { weekday: "long", month: "long", day: "numeric" })} role="group">
              {items.map(({ o, start: s, end: e }, index) => {
                const place = layout[index]!;
                const top = ((s - start) / 3_600_000) * HOUR_PX;
                const height = Math.max(((e - s) / 3_600_000) * HOUR_PX, MIN_BLOCK_PX);
                return (
                  <button
                    key={`${o.eventId}:${o.occurrenceDate}`}
                    {...eventButton(o, "calendar-block")}
                    style={{
                      top,
                      height,
                      left: `calc(${(place.lane / place.lanes) * 100}% + 2px)`,
                      width: `calc(${100 / place.lanes}% - 4px)`,
                    }}
                  >
                    <strong>{o.title}</strong>
                    {height >= 33 && <time dateTime={o.start}>{whenLabel(o)}</time>}
                    {height >= 48 && o.location && <small>{o.location}</small>}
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
  );
}

function AgendaView({
  days,
  today,
  occurrences,
  eventButton,
  nameOf,
  loading,
  showAll,
}: {
  days: string[];
  today: string;
  occurrences: Occurrence[];
  eventButton: EventButton;
  nameOf(o: Occurrence): string;
  loading: boolean;
  /** The button that shows every calendar again, when all of them are hidden. */
  showAll: ReactNode;
}) {
  const groups = days
    .map((day) => ({ day, items: occurrences.filter((o) => onDay(o, day)) }))
    .filter((g) => g.items.length);
  if (!groups.length && !loading)
    return showAll ? (
      <div className="empty-state">
        <EyeSlash size={20} aria-hidden="true" />
        <h2>All calendars are hidden</h2>
        <p>Tick a calendar in the sidebar to see its events here.</p>
        {showAll}
      </div>
    ) : (
      <div className="empty-state">
        <CalendarBlank size={20} aria-hidden="true" />
        <h2>Nothing scheduled</h2>
        <p>
          No events from <time dateTime={days[0]}>{formatDay(days[0]!)}</time> to{" "}
          <time dateTime={days.at(-1)}>{formatDay(days.at(-1)!)}</time> on the calendars shown.
        </p>
      </div>
    );
  return (
    <ol className="calendar-agenda" aria-label="Agenda">
      {groups.map(({ day, items }) => (
        <li key={day}>
          <h2>
            <time dateTime={day}>
              {format.day(day, { weekday: "long", month: "short", day: "numeric" })}
            </time>
            {day === today && <span className="badge accent">Today</span>}
          </h2>
          <ul>
            {items.map((o) => (
              <li key={`${o.eventId}:${o.occurrenceDate}`}>
                <button {...eventButton(o, "calendar-agenda-row")}>
                  <time dateTime={o.start}>{whenLabel(o)}</time>
                  <span className="calendar-dot" />
                  <strong>{o.title}</strong>
                  {o.location && <small>{o.location}</small>}
                  {o.myResponse && (
                    <span className={`badge${responseTones[o.myResponse]}`}>
                      {responseLabels[o.myResponse]}
                    </span>
                  )}
                  <span className="calendar-agenda-calendar">{nameOf(o)}</span>
                </button>
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ol>
  );
}
