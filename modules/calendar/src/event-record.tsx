import { useCallback, useEffect, useState } from "react";
import { z } from "zod";
import {
  AttendanceResult,
  CalendarList,
  EventRangeResult,
  EventRecord,
  EventResult,
} from "@owneverything/contracts";
import type { ActionClient, RecordPageProps } from "@owneverything/core/web";
import { EventForm } from "./event-form.tsx";
import { Markdown } from "./markdown.tsx";
import {
  browserTimeZone,
  errorText,
  format,
  localDay,
  parseRecordId,
  responseLabels,
  shiftDay,
  whenLabel,
  type Calendar,
  type Occurrence,
} from "./web-shared.ts";

type Event = z.infer<typeof EventRecord>;
const recordTypes = {
  project: { module: "projects", type: "project", label: "Project" },
  deal: { module: "crm", type: "deal", label: "Deal" },
  ticket: { module: "support", type: "ticket", label: "Ticket" },
  document: { module: "documents", type: "document", label: "Document" },
} as const;
const weekdayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function repeats(event: Event) {
  const r = event.recurrence;
  if (r.frequency === "none") return null;
  const until = r.until
    ? ` until ${format.day(r.until, { month: "short", day: "numeric", year: "numeric" })}`
    : "";
  if (r.frequency === "daily") return `Every day${until}`;
  if (r.frequency === "monthly")
    return `Every month on day ${Number(event.start.date.slice(8))}${until}`;
  return `Every week on ${r.weekdays.map((d) => weekdayNames[d - 1]).join(", ")}${until}`;
}

export function EventRecordView(props: RecordPageProps) {
  if (!props.actions)
    return (
      <p role="status">Sign in to open calendar events. This preview has no calendar data.</p>
    );
  return <LiveEventRecord {...props} actions={props.actions} />;
}

function LiveEventRecord({
  reference,
  actions,
  records,
  onChanged,
  draft,
  confirm,
}: RecordPageProps & { actions: ActionClient }) {
  const { eventId, date } = parseRecordId(reference.id);
  const [event, setEvent] = useState<Event | null>(null);
  const [occurrence, setOccurrence] = useState<Occurrence | null>(null);
  const [calendars, setCalendars] = useState<Calendar[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    async function load() {
      const next = EventRecord.parse(await actions.execute("calendar.event.get", { id: eventId }));
      const list = CalendarList.parse(await actions.execute("calendar.calendar.list", {}));
      let found: Occurrence | null = null;
      if (date) {
        const range = EventRangeResult.parse(
          await actions.execute("calendar.event.range", {
            from: new Date(Date.parse(`${shiftDay(date, -30)}T00:00:00Z`)).toISOString(),
            to: new Date(Date.parse(`${shiftDay(date, 32)}T00:00:00Z`)).toISOString(),
          }),
        );
        found =
          range.occurrences.find((o) => o.eventId === eventId && o.occurrenceDate === date) ??
          null;
      }
      if (!cancelled) {
        setEvent(next);
        setCalendars(list.calendars);
        setOccurrence(found);
      }
    }
    void load()
      .catch((cause) => {
        if (!cancelled) {
          setEvent(null);
          setError(errorText(cause));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, eventId, date, reload]);
  const report = useCallback(
    (state: { dirty: boolean; pending: boolean }) => draft?.report(state),
    [draft],
  );
  useEffect(() => {
    if (!editing) draft?.report({ dirty: false, pending: busy });
  }, [editing, busy, draft]);

  async function run(name: string, input: object, message: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await actions.execute(name, input, crypto.randomUUID());
      setNotice(message);
      onChanged();
      setReload((n) => n + 1);
      return true;
    } catch (cause) {
      setError(errorText(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (loading && !event) return <p role="status">Loading event…</p>;
  if (!event)
    return (
      <div role="alert">
        <p>{error || "This event is unavailable or you no longer have access."}</p>
        <button onClick={() => setReload((n) => n + 1)}>Retry loading event</button>
      </div>
    );
  if (editing)
    return (
      <article className="calendar-record">
        <p className="record-caption">Editing the whole series · Version {event.version}</p>
        <EventForm
          actions={actions}
          calendars={calendars}
          event={event}
          onState={report}
          onCancel={async () => {
            if (!draft || (await draft.confirmDiscard())) setEditing(false);
          }}
          onSaved={(result: z.infer<typeof EventResult>) => {
            setEditing(false);
            setNotice(`Event saved (version ${result.version}).`);
            draft?.report({ dirty: false, pending: false });
            onChanged();
            setReload((n) => n + 1);
          }}
        />
      </article>
    );
  const zone = browserTimeZone();
  const override = date ? event.overrides.find((o) => o.date === date) : undefined;
  const when = occurrence
    ? `${format.day(occurrence.allDay ? occurrence.startDate : localDay(new Date(occurrence.start)), { weekday: "long", month: "long", day: "numeric", year: "numeric" })} · ${whenLabel(occurrence)}`
    : event.allDay
      ? `${format.day(event.start.date, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}${event.end.date !== event.start.date ? ` – ${format.day(event.end.date, { month: "long", day: "numeric" })}` : ""} · All day`
      : `${new Date(event.startAt).toLocaleString(undefined, { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })} – ${format.time(event.endAt)}`;
  const cancelled = override?.cancelled ?? false;
  const accent = calendars.find((c) => c.id === event.calendarId)?.color ?? "slate";
  return (
    <article className={`calendar-record calendar-color-${accent}`} aria-busy={busy}>
      <p className="record-caption">
        {event.calendarName ?? "Invitation"} · Version {event.version}
      </p>
      <h3 className={cancelled ? "calendar-cancelled" : undefined}>
        {occurrence?.title ?? event.title}
      </h3>
      {cancelled && <p className="calendar-flag">This occurrence is cancelled.</p>}
      <dl className="record-properties">
        <dt>When</dt>
        <dd>
          {cancelled && date
            ? format.day(date, { weekday: "long", month: "long", day: "numeric" })
            : when}
          {event.timeZone !== zone && !event.allDay && (
            <small className="calendar-zone"> · Event time zone {event.timeZone}</small>
          )}
        </dd>
        {repeats(event) && (
          <>
            <dt>Repeats</dt>
            <dd>{repeats(event)}</dd>
          </>
        )}
        {(occurrence?.location || event.location) && (
          <>
            <dt>Where</dt>
            <dd>{occurrence?.location ?? event.location}</dd>
          </>
        )}
        <dt>Organizer</dt>
        <dd>{event.organizerName ?? "Former member"}</dd>
        {event.reminderMinutes !== null && (
          <>
            <dt>Reminder</dt>
            <dd>
              On Home{" "}
              {event.reminderMinutes === 0
                ? "at the start"
                : `${event.reminderMinutes >= 60 ? `${event.reminderMinutes / 60} h` : `${event.reminderMinutes} min`} before`}
            </dd>
          </>
        )}
      </dl>
      {event.myAttendance && (
        <section className="calendar-attendance" aria-label="Your attendance">
          <h4>Will you attend?</h4>
          <div role="group" aria-label="Attendance response">
            {(["accepted", "tentative", "declined"] as const).map((response) => (
              <button
                key={response}
                disabled={busy}
                aria-pressed={event.myAttendance?.response === response}
                className={event.myAttendance?.response === response ? "active" : undefined}
                onClick={async () => {
                  setBusy(true);
                  setError("");
                  try {
                    AttendanceResult.parse(
                      await actions.execute(
                        "calendar.attendance.respond",
                        {
                          eventId: event.id,
                          response,
                          expectedVersion: event.myAttendance!.version,
                        },
                        crypto.randomUUID(),
                      ),
                    );
                    setNotice(`Response saved: ${responseLabels[response]}.`);
                    onChanged();
                    setReload((n) => n + 1);
                  } catch (cause) {
                    setError(errorText(cause));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {responseLabels[response]}
              </button>
            ))}
          </div>
          {event.recurrence.frequency !== "none" && (
            <p className="record-caption">Your answer applies to every occurrence.</p>
          )}
        </section>
      )}
      {event.attendees.length > 0 && (
        <section aria-label="Attendees">
          <h4>Attendees</h4>
          <ul className="calendar-attendees">
            {event.attendees.map((a) => (
              <li key={`${a.kind}:${a.id}`}>
                <span>{a.name ?? (a.kind === "member" ? "Former member" : "Contact")}</span>
                <small className={`calendar-response calendar-response-${a.response ?? "contact"}`}>
                  {a.response ? responseLabels[a.response] : "Contact"}
                </small>
              </li>
            ))}
          </ul>
        </section>
      )}
      {event.links.length > 0 && (
        <section aria-label="Linked records">
          <h4>Linked records</h4>
          <ul className="calendar-links">
            {event.links.map((link) => {
              const target = recordTypes[link.kind];
              return (
                <li key={`${link.kind}:${link.id}`}>
                  <small>{target.label}</small>
                  <button
                    className="record-link"
                    disabled={link.title === null}
                    onClick={() => records.open({ module: target.module, type: target.type, id: link.id })}
                  >
                    {link.title ?? "Unavailable to you"}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <Markdown source={event.description} />
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {event.canEdit && (
        <div className="calendar-record-actions">
          <button
            disabled={busy}
            onClick={() => {
              setNotice("");
              setEditing(true);
            }}
          >
            Edit event
          </button>
          {date && event.recurrence.frequency !== "none" && (
            override ? (
              <button
                disabled={busy}
                onClick={() =>
                  void run(
                    "calendar.occurrence.reset",
                    { eventId: event.id, date, expectedVersion: event.version },
                    "Occurrence restored to the series.",
                  )
                }
              >
                Restore this occurrence
              </button>
            ) : (
              <button
                disabled={busy}
                onClick={() =>
                  void run(
                    "calendar.occurrence.update",
                    { eventId: event.id, date, expectedVersion: event.version, cancelled: true },
                    "Occurrence cancelled.",
                  )
                }
              >
                Cancel this occurrence
              </button>
            )
          )}
          <button
            disabled={busy}
            onClick={async () => {
              const ok = confirm
                ? await confirm({
                    title: "Delete event",
                    message:
                      event.recurrence.frequency === "none"
                        ? `Delete “${event.title}”? Attendance and links are removed too.`
                        : `Delete every occurrence of “${event.title}”? Attendance and changed occurrences are removed too.`,
                    confirmLabel: "Delete event",
                    tone: "danger",
                  })
                : window.confirm(`Delete “${event.title}”?`);
              if (!ok) return;
              setBusy(true);
              try {
                await actions.execute(
                  "calendar.event.delete",
                  { id: event.id, expectedVersion: event.version },
                  crypto.randomUUID(),
                );
                onChanged();
                records.close();
              } catch (cause) {
                setError(errorText(cause));
                setBusy(false);
              }
            }}
          >
            Delete event
          </button>
        </div>
      )}
      <button className="record-refresh quiet" disabled={busy} onClick={() => setReload((n) => n + 1)}>
        Reload latest event
      </button>
    </article>
  );
}
