import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  AttendanceResult,
  CalendarList,
  EventRangeResult,
  EventRecord,
  EventResult,
} from "@owneverything/contracts";
import {
  errorText,
  formatDay,
  isUnavailable,
  type ActionClient,
  type RecordPageProps,
} from "@owneverything/core/web";
import { Avatar, Owen } from "@owneverything/ui";
import { EventForm } from "./event-form.tsx";
import { Markdown } from "./markdown.tsx";
import {
  browserTimeZone,
  format,
  localDay,
  parseRecordId,
  reminderLabel,
  responseLabels,
  responseTones,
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
const longDay = (day: string) =>
  format.day(day, { weekday: "long", month: "long", day: "numeric", year: "numeric" });

function repeats(event: Event) {
  const r = event.recurrence;
  if (r.frequency === "none") return null;
  const until = r.until ? ` until ${formatDay(r.until)}` : "";
  if (r.frequency === "daily") return `Every day${until}`;
  if (r.frequency === "monthly")
    return `Every month on day ${Number(event.start.date.slice(8))}${until}`;
  return `Every week on ${r.weekdays.map((d) => weekdayNames[d - 1]).join(", ")}${until}`;
}

export function EventRecordView(props: RecordPageProps) {
  if (!props.actions)
    return (
      <p className="module-status" role="status">
        Sign in to open calendar events. This preview has no calendar data.
      </p>
    );
  return <LiveEventRecord {...props} actions={props.actions} />;
}

function LiveEventRecord({
  reference,
  actions,
  records,
  presentation,
  onChanged,
  onUnavailable,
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
        onUnavailable?.(false);
      }
    }
    void load()
      .catch((cause) => {
        if (cancelled) return;
        setEvent(null);
        setError(errorText(cause));
        // A removed event, or one the member cannot read: the host then leaves
        // out the sections other apps add under the message.
        if (isUnavailable(cause)) onUnavailable?.();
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
  // Focus follows the switch: into the form's first field, and back to the button that opened it.
  const form = useRef<HTMLElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (editing) form.current?.querySelector<HTMLElement>("input, button")?.focus();
    else if (wasEditing.current) editButton.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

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

  if (loading && !event)
    return (
      <p className="module-status" role="status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading event…
      </p>
    );
  const full = presentation === "full";
  if (!event) {
    const message = error || "This event is unavailable or you no longer have access.";
    const retry = (
      <button type="button" className="quiet" onClick={() => setReload((n) => n + 1)}>
        Retry loading event
      </button>
    );
    // On its own page the message is the page's heading.
    return full ? (
      <div className="empty-state page-message" role="alert">
        <h1>{message}</h1>
        {retry}
      </div>
    ) : (
      <div className="notice danger" role="alert">
        <span>{message}</span>
        {retry}
      </div>
    );
  }
  // On its own page the event's title is the page's heading.
  const [Title, Heading] = full ? (["h1", "h2"] as const) : (["h3", "h4"] as const);
  const recurring = event.recurrence.frequency !== "none";
  const accent = calendars.find((c) => c.id === event.calendarId)?.color ?? "slate";
  const context = (
    <p className="record-caption calendar-record-context">
      <span className="calendar-dot" aria-hidden="true" />
      {event.calendarName ?? "Invitation"} · Version {event.version}
    </p>
  );
  if (editing)
    return (
      <article
        className={`calendar-record calendar-color-${accent}${full ? " calendar-record-page" : ""}`}
      >
        {context}
        <Title>{event.title}</Title>
        <section ref={form} className="calendar-record-section" aria-label="Edit event">
          <Heading>Edit event</Heading>
          {recurring && (
            <p className="notice">Changes apply to every occurrence of this event.</p>
          )}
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
        </section>
      </article>
    );
  const zone = browserTimeZone();
  const override = date ? event.overrides.find((o) => o.date === date) : undefined;
  const cancelled = override?.cancelled ?? false;
  const when =
    cancelled && date
      ? { at: date, text: longDay(date) }
      : occurrence
        ? {
            at: occurrence.allDay ? occurrence.startDate : occurrence.start,
            text: `${longDay(occurrence.allDay ? occurrence.startDate : localDay(new Date(occurrence.start)))} · ${whenLabel(occurrence)}`,
          }
        : event.allDay
          ? {
              at: event.start.date,
              text: `${longDay(event.start.date)}${event.end.date !== event.start.date ? ` – ${format.day(event.end.date, { month: "long", day: "numeric" })}` : ""} · All day`,
            }
          : {
              at: event.startAt,
              text: `${longDay(localDay(new Date(event.startAt)))} · ${format.time(event.startAt)} – ${format.time(event.endAt)}`,
            };
  const where = occurrence ? occurrence.location : event.location;
  return (
    <article className={`calendar-record calendar-color-${accent}`} aria-busy={busy}>
      {context}
      <Title className={cancelled ? "calendar-cancelled" : undefined}>
        {occurrence?.title ?? event.title}
      </Title>
      {cancelled && (
        <p className="notice warn" role="status">
          This occurrence is cancelled.
        </p>
      )}
      <dl className="record-properties">
        <dt>When</dt>
        <dd>
          <time dateTime={when.at}>{when.text}</time>
          {event.timeZone !== zone && !event.allDay && (
            <small>
              Shown in your time zone. The event is set in {event.timeZone}.
            </small>
          )}
        </dd>
        {recurring && (
          <>
            <dt>Repeats</dt>
            <dd>{repeats(event)}</dd>
          </>
        )}
        {where && (
          <>
            <dt>Where</dt>
            <dd>{where}</dd>
          </>
        )}
        <dt>Organizer</dt>
        <dd className="calendar-person">
          <Avatar name={event.organizerName} />
          <span>{event.organizerName ?? "Former member"}</span>
        </dd>
        {event.reminderMinutes !== null && !event.allDay && (
          <>
            <dt>Reminder</dt>
            <dd>{reminderLabel(event.reminderMinutes)} · in-app notification</dd>
          </>
        )}
      </dl>
      {event.myAttendance && (
        <section className="calendar-record-section" aria-label="Your attendance">
          <Heading>Will you attend?</Heading>
          <div className="segmented" role="group" aria-label="Attendance response">
            {(["accepted", "tentative", "declined"] as const).map((response) => (
              <button
                key={response}
                type="button"
                disabled={busy}
                aria-pressed={event.myAttendance?.response === response}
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
          {recurring && <p className="record-caption">Your answer applies to every occurrence.</p>}
        </section>
      )}
      {event.description.trim() && (
        <section className="calendar-record-section" aria-label="Description">
          <Heading>Description</Heading>
          <Markdown source={event.description} />
        </section>
      )}
      {event.attendees.length > 0 && (
        <section className="calendar-record-section" aria-label="Attendees">
          <Heading>
            Attendees <span className="count">{event.attendees.length}</span>
          </Heading>
          <ul className="calendar-attendees">
            {event.attendees.map((a) => (
              <li key={`${a.kind}:${a.id}`}>
                <span className="calendar-person">
                  <Avatar name={a.name} />
                  <span>{a.name ?? (a.kind === "member" ? "Former member" : "Contact")}</span>
                </span>
                {a.response ? (
                  <span className={`badge${responseTones[a.response]}`}>
                    {responseLabels[a.response]}
                  </span>
                ) : (
                  <small>Contact</small>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {event.links.length > 0 && (
        <section className="task-relations" aria-label="Linked records">
          <Heading>Linked records</Heading>
          <ul>
            {event.links.map((link) => {
              const target = recordTypes[link.kind];
              return (
                <li key={`${link.kind}:${link.id}`}>
                  <button
                    type="button"
                    className="record-related-link"
                    disabled={link.title === null}
                    onClick={() => records.open({ module: target.module, type: target.type, id: link.id })}
                  >
                    <span>{link.title ?? "Unavailable to you"}</span>
                    <small>{target.label}</small>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <div className="dialog-actions">
        {event.canEdit && confirm && (
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={async () => {
              if (
                !(await confirm?.({
                  title: "Delete event",
                  message: recurring
                    ? `Delete every occurrence of “${event.title}”? Attendance and changed occurrences are removed too.`
                    : `Delete “${event.title}”? Attendance and links are removed too.`,
                  confirmLabel: "Delete event",
                  tone: "danger",
                }))
              )
                return;
              setBusy(true);
              try {
                await actions.execute(
                  "calendar.event.delete",
                  { id: event.id, expectedVersion: event.version },
                  crypto.randomUUID(),
                );
                // The write is done: tell the draft guard, or closing waits for it forever.
                draft?.report({ dirty: false, pending: false });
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
        )}
        <button type="button" className="quiet" disabled={busy} onClick={() => setReload((n) => n + 1)}>
          Reload event
        </button>
        {event.canEdit &&
          date &&
          recurring &&
          (override ? (
            <button
              type="button"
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
              type="button"
              disabled={busy}
              onClick={() =>
                void run(
                  "calendar.occurrence.update",
                  { eventId: event.id, date, expectedVersion: event.version, cancelled: true },
                  // The record's own "This occurrence is cancelled." confirms it.
                  "",
                )
              }
            >
              Cancel this occurrence
            </button>
          ))}
        {event.canEdit && (
          <button
            ref={editButton}
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => {
              setNotice("");
              setEditing(true);
            }}
          >
            Edit event
          </button>
        )}
        {error && (
          <p className="notice danger" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="notice success" role="status">
            {notice}
          </p>
        )}
      </div>
    </article>
  );
}
