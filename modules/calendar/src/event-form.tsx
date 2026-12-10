import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import {
  CalendarTimeZone,
  EventRecord,
  EventResult,
  WorkspaceMember,
} from "@owneverything/contracts";
import { errorText, type ActionClient } from "@owneverything/core/web";
import { AskAi, Avatar, Combobox } from "@owneverything/ui";
import { eventExamples, scheduleEventsPrompt } from "./ask-ai.ts";
import {
  browserTimeZone,
  localDay,
  reminderLabel,
  timeZones,
  type Calendar,
} from "./web-shared.ts";

type Event = z.infer<typeof EventRecord>;
type LinkKind = "project" | "deal" | "ticket" | "document";
type Reference = { id: string; title: string | null };
type Frequency = "none" | "daily" | "weekly" | "monthly";

const weekdayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const reminderOptions = ["0", "5", "15", "30", "60", "1440"];
const isoWeekday = (date: string) => {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1;
};

/** How each linkable module is searched, by public action name only. */
const linkSearch: Record<
  LinkKind | "contact",
  {
    label: string;
    permission: string;
    action: string;
    input(query: string): object;
    title(row: Record<string, unknown>): string;
  }
> = {
  project: {
    label: "Project",
    permission: "project:read",
    action: "projects.project.search",
    input: (query) => ({ query, today: localDay(), limit: 8 }),
    title: (row) => String(row["name"]),
  },
  deal: {
    label: "Deal",
    permission: "deal:read",
    action: "crm.deal.search",
    input: (query) => ({ query, limit: 8 }),
    title: (row) => String(row["name"]),
  },
  ticket: {
    label: "Ticket",
    permission: "support:read",
    action: "support.ticket.list",
    input: (query) => ({ query, limit: 8 }),
    title: (row) => String(row["subject"]),
  },
  document: {
    label: "Document",
    permission: "documents:read",
    action: "documents.document.search",
    input: (query) => ({ query, limit: 8 }),
    title: (row) => String(row["title"]),
  },
  contact: {
    label: "Contact",
    permission: "person:read",
    action: "crm.contact.search",
    input: (query) => ({ query, limit: 8 }),
    title: (row) => String(row["displayName"]),
  },
};
const Rows = z.union([
  z.array(z.looseObject({ id: z.string() })),
  z.looseObject({ rows: z.array(z.looseObject({ id: z.string() })) }),
]);

function ReferenceSearch({
  actions,
  kind,
  exclude,
  onPick,
}: {
  actions: ActionClient;
  kind: LinkKind | "contact";
  exclude: Set<string>;
  onPick(reference: { id: string; title: string }): void;
}) {
  const source = linkSearch[kind];
  const noun = source.label.toLowerCase();
  const [query, setQuery] = useState("");
  // The rows found, and the search text they answer.
  const [found, setFound] = useState<{ query: string; rows: { id: string; title: string }[] }>({
    query: "",
    rows: [],
  });
  const [error, setError] = useState("");
  const wanted = query.trim();
  useEffect(() => {
    setError("");
    if (!wanted) {
      setFound((current) => (current.query ? { query: "", rows: [] } : current));
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void actions
        .execute(source.action, source.input(wanted))
        .then((value) => {
          if (cancelled) return;
          const parsed = Rows.parse(value);
          const list = Array.isArray(parsed) ? parsed : parsed.rows;
          setFound({
            query: wanted,
            rows: list.map((row) => ({ id: row.id, title: source.title(row) })),
          });
        })
        .catch((cause) => {
          if (cancelled) return;
          setFound({ query: wanted, rows: [] });
          setError(errorText(cause));
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [actions, wanted, source]);
  return (
    <Combobox
      ariaLabel={`Find a ${noun}`}
      placeholder={`Find a ${noun}…`}
      searchPlaceholder={`Search ${noun}s…`}
      emptyText={
        error
          ? `Search is unavailable: ${error}`
          : !wanted
            ? "Results appear as you type."
            : found.query === wanted
              ? "No matches."
              : "Searching…"
      }
      options={found.rows
        .filter((row) => !exclude.has(row.id))
        .map((row) => ({
          value: row.id,
          label: row.title,
          ...(kind === "contact" ? { icon: <Avatar name={row.title} size={18} /> } : {}),
        }))}
      value={null}
      onChange={(id) => {
        const row = found.rows.find((r) => r.id === id);
        if (row) onPick(row);
      }}
      onQueryChange={setQuery}
    />
  );
}

export interface EventFormProps {
  actions: ActionClient;
  calendars: Calendar[];
  event: Event | null;
  /** The day a new event starts on. */
  day?: string;
  /** A title and one sentence above the fields, for a form shown in a dialog. */
  heading?: ReactNode;
  onSaved(result: z.infer<typeof EventResult>): void;
  onCancel(): void;
  onState?(state: { dirty: boolean; pending: boolean }): void;
}

/** Create or edit an event. Times are wall-clock values in the chosen zone. */
export function EventForm({
  actions,
  calendars,
  event,
  day,
  heading,
  onSaved,
  onCancel,
  onState,
}: EventFormProps) {
  const writable = calendars.filter(
    (c) => c.access !== "view" || c.id === event?.calendarId,
  );
  const today = day ?? localDay();
  const initial = useMemo(
    () => ({
      calendarId: event?.calendarId ?? writable[0]?.id ?? "",
      title: event?.title ?? "",
      description: event?.description ?? "",
      allDay: event?.allDay ?? false,
      timeZone: event?.timeZone ?? browserTimeZone(),
      startDate: event?.start.date ?? today,
      startTime: event?.start.time ?? "09:00",
      endDate: event?.end.date ?? today,
      endTime: event?.end.time ?? "10:00",
      location: event?.location ?? "",
      frequency: (event?.recurrence.frequency ?? "none") as Frequency,
      weekdays:
        event?.recurrence.frequency === "weekly"
          ? event.recurrence.weekdays
          : [isoWeekday(event?.start.date ?? today)],
      until:
        event && event.recurrence.frequency !== "none"
          ? (event.recurrence.until ?? "")
          : "",
      reminder: event?.reminderMinutes === null || !event ? "" : String(event.reminderMinutes),
      members: event?.attendees.filter((a) => a.kind === "member").map((a) => a.id) ?? [],
      contacts:
        event?.attendees
          .filter((a) => a.kind === "contact")
          .map((a) => ({ id: a.id, title: a.name })) ?? ([] as Reference[]),
      links:
        event?.links.map((l) => ({ kind: l.kind, id: l.id, title: l.title })) ??
        ([] as (Reference & { kind: LinkKind })[]),
    }),
    [event?.id, event?.version],
  );
  const [form, setForm] = useState(initial);
  const [members, setMembers] = useState<z.infer<typeof WorkspaceMember>[]>([]);
  const [linkKind, setLinkKind] = useState<LinkKind>("project");
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  const zones = useMemo(timeZones, []);
  const id = useId();
  // An offset set through the API keeps its own option.
  const reminders = [...new Set([...reminderOptions, form.reminder])]
    .filter(Boolean)
    .sort((a, b) => Number(a) - Number(b));
  useEffect(() => onState?.({ dirty, pending: busy }), [dirty, busy, onState]);
  useEffect(() => {
    if (!actions.permissions.includes("member:read")) return;
    let cancelled = false;
    void actions
      .execute("workspace.member.list", { limit: 100 })
      .then((value) => {
        if (!cancelled) setMembers(z.array(WorkspaceMember).parse(value));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [actions]);
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    setDirty(true);
  };
  const linkKinds = (Object.keys(linkSearch) as (LinkKind | "contact")[]).filter(
    (kind): kind is LinkKind =>
      kind !== "contact" && actions.permissions.includes(linkSearch[kind].permission),
  );
  const canInviteContacts = actions.permissions.includes("person:read");
  async function submit() {
    const recurrence =
      form.frequency === "none"
        ? { frequency: "none" }
        : form.frequency === "weekly"
          ? { frequency: "weekly", weekdays: form.weekdays, until: form.until || null }
          : { frequency: form.frequency, until: form.until || null };
    const input = {
      calendarId: form.calendarId,
      title: form.title,
      description: form.description,
      allDay: form.allDay,
      timeZone: form.timeZone,
      start: { date: form.startDate, time: form.allDay ? null : form.startTime },
      end: { date: form.endDate, time: form.allDay ? null : form.endTime },
      location: form.location,
      attendees: { members: form.members, contacts: form.contacts.map((c) => c.id) },
      recurrence,
      reminderMinutes: form.reminder === "" ? null : Number(form.reminder),
      links: form.links.map(({ kind, id }) => ({ kind, id })),
      ...(event ? { id: event.id, expectedVersion: event.version } : {}),
    };
    const fingerprint = JSON.stringify(input);
    if (pending.current?.fingerprint !== fingerprint)
      pending.current = { fingerprint, key: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      const result = EventResult.parse(
        await actions.execute(
          event ? "calendar.event.update" : "calendar.event.create",
          input,
          pending.current.key,
        ),
      );
      pending.current = null;
      setDirty(false);
      onSaved(result);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  if (!writable.length)
    return (
      <div>
        {heading}
        <p className="notice" role="status">
          You cannot add events to any calendar you can see.
        </p>
        <div className="dialog-actions">
          <button className="quiet" type="button" onClick={onCancel}>
            Close
          </button>
        </div>
      </div>
    );
  return (
    <form
      className="record-edit-form calendar-form"
      aria-busy={busy}
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) void submit();
      }}
    >
      {heading}
      {!event && (
        <AskAi
          compact
          title="Ask your AI to schedule it"
          label="Describe the event"
          placeholder={eventExamples[0]}
          prompt={scheduleEventsPrompt.render}
          copiedHint="Copied. Paste it into your AI client. The event appears on the calendar."
        />
      )}
      <fieldset className="record-fields" disabled={busy}>
        <label>
          Title
          <input
            required
            maxLength={200}
            value={form.title}
            onChange={(e) => set("title", e.target.value)}
            placeholder="Planning review"
          />
        </label>
        <label>
          Calendar
          <select value={form.calendarId} onChange={(e) => set("calendarId", e.target.value)}>
            {writable.map((c) => (
              <option key={c.id} value={c.id}>
                {c.kind === "team" ? c.name : `${c.name} (personal)`}
              </option>
            ))}
          </select>
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={form.allDay}
            onChange={(e) => set("allDay", e.target.checked)}
          />
          All day
        </label>
        <div className="record-field-pair">
          <label>
            Starts
            <input
              type="date"
              required
              value={form.startDate}
              onChange={(e) => {
                const value = e.target.value;
                setForm((current) => ({
                  ...current,
                  startDate: value,
                  endDate: current.endDate < value ? value : current.endDate,
                  weekdays:
                    current.frequency === "weekly" && value
                      ? [...new Set([...current.weekdays, isoWeekday(value)])]
                      : value
                        ? [isoWeekday(value)]
                        : current.weekdays,
                }));
                setDirty(true);
              }}
            />
          </label>
          {!form.allDay && (
            <label>
              Start time
              <input
                type="time"
                required
                value={form.startTime}
                onChange={(e) => set("startTime", e.target.value)}
              />
            </label>
          )}
        </div>
        <div className="record-field-pair">
          <label>
            Ends
            <input
              type="date"
              required
              min={form.startDate}
              value={form.endDate}
              onChange={(e) => set("endDate", e.target.value)}
            />
          </label>
          {!form.allDay && (
            <label>
              End time
              <input
                type="time"
                required
                value={form.endTime}
                onChange={(e) => set("endTime", e.target.value)}
              />
            </label>
          )}
        </div>
        <label>
          Time zone
          <input
            list={`${id}zones`}
            required
            value={form.timeZone}
            onChange={(e) => {
              // The browser reports an unknown zone at the field, as it does a missing value.
              e.target.setCustomValidity(
                CalendarTimeZone.safeParse(e.target.value).success
                  ? ""
                  : "Choose a time zone from the list, such as America/Denver.",
              );
              set("timeZone", e.target.value);
            }}
          />
          <datalist id={`${id}zones`}>
            {zones.map((zone) => (
              <option key={zone} value={zone} />
            ))}
          </datalist>
        </label>
        <div className="record-field-pair">
          <label>
            Repeats
            <select
              value={form.frequency}
              onChange={(e) => set("frequency", e.target.value as Frequency)}
            >
              <option value="none">Does not repeat</option>
              <option value="daily">Every day</option>
              <option value="weekly">Every week</option>
              <option value="monthly">Every month on this date</option>
            </select>
          </label>
          {form.frequency !== "none" && (
            <label>
              Until
              <input
                type="date"
                min={form.startDate}
                value={form.until}
                onChange={(e) => set("until", e.target.value)}
              />
            </label>
          )}
        </div>
        {form.frequency === "weekly" && (
          <fieldset className="calendar-repeat-days">
            <legend>Repeat on</legend>
            {weekdayNames.map((name, index) => {
              const value = index + 1;
              const first = value === isoWeekday(form.startDate);
              return (
                <label key={name}>
                  <input
                    type="checkbox"
                    checked={form.weekdays.includes(value)}
                    disabled={first}
                    onChange={(e) =>
                      set(
                        "weekdays",
                        e.target.checked
                          ? [...form.weekdays, value].sort()
                          : form.weekdays.filter((d) => d !== value),
                      )
                    }
                  />
                  {name}
                </label>
              );
            })}
          </fieldset>
        )}
        <label>
          Location
          <input
            maxLength={300}
            value={form.location}
            onChange={(e) => set("location", e.target.value)}
            placeholder="Room, address or call link"
          />
        </label>
        {form.allDay ? (
          <p className="record-caption">All-day events have no reminders.</p>
        ) : (
          <label>
            <span id={`${id}reminder`}>Reminder</span>
            <select
              aria-labelledby={`${id}reminder`}
              aria-describedby={`${id}reminder-hint`}
              value={form.reminder}
              onChange={(e) => set("reminder", e.target.value)}
            >
              <option value="">No reminder</option>
              {reminders.map((value) => (
                <option key={value} value={value}>
                  {reminderLabel(Number(value))}
                </option>
              ))}
            </select>
            <small id={`${id}reminder-hint`}>
              A notification for the organizer and for members who have not declined. No email is
              sent.
            </small>
          </label>
        )}
        <label>
          Description
          <textarea
            rows={4}
            maxLength={8000}
            value={form.description}
            onChange={(e) => set("description", e.target.value)}
            placeholder="Markdown supported"
          />
        </label>
        <label>
          Members attending
          {members.length === 0 ? (
            <small>
              {actions.permissions.includes("member:read")
                ? "Loading members…"
                : "Your role cannot list workspace members."}
            </small>
          ) : (
            <Combobox
              multiple
              ariaLabel="Members attending"
              placeholder="No members invited"
              searchPlaceholder="Search members…"
              options={members.map((m) => ({
                value: m.id,
                label: m.name,
                icon: <Avatar name={m.name} size={18} />,
              }))}
              value={form.members}
              onChange={(next) => set("members", Array.isArray(next) ? [...next] : [])}
            />
          )}
        </label>
        {(canInviteContacts || form.contacts.length > 0) && (
          <fieldset className="calendar-picker">
            <legend>Contacts attending</legend>
            {form.contacts.map((c) => (
              <p key={c.id} className="calendar-chosen">
                <span className="calendar-person">
                  <Avatar name={c.title} />
                  <span>{c.title ?? "Contact"}</span>
                </span>
                <button
                  className="quiet danger"
                  type="button"
                  aria-label={`Remove ${c.title ?? "contact"}`}
                  onClick={() => set("contacts", form.contacts.filter((x) => x.id !== c.id))}
                >
                  Remove
                </button>
              </p>
            ))}
            {canInviteContacts && (
              <ReferenceSearch
                actions={actions}
                kind="contact"
                exclude={new Set(form.contacts.map((c) => c.id))}
                onPick={(c) => set("contacts", [...form.contacts, c])}
              />
            )}
          </fieldset>
        )}
        <fieldset className="calendar-picker">
          <legend>Linked records</legend>
          {form.links.map((l) => (
            <p key={`${l.kind}:${l.id}`} className="calendar-chosen">
              <span>
                <small>{linkSearch[l.kind].label}</small> {l.title ?? "Unavailable record"}
              </span>
              <button
                className="quiet danger"
                type="button"
                aria-label={`Remove link ${l.title ?? l.kind}`}
                onClick={() =>
                  set(
                    "links",
                    form.links.filter((x) => !(x.kind === l.kind && x.id === l.id)),
                  )
                }
              >
                Remove
              </button>
            </p>
          ))}
          {linkKinds.length > 0 && form.links.length < 10 ? (
            <div className="calendar-link-add">
              <select
                aria-label="Link type"
                value={linkKinds.includes(linkKind) ? linkKind : linkKinds[0]}
                onChange={(e) => setLinkKind(e.target.value as LinkKind)}
              >
                {linkKinds.map((kind) => (
                  <option key={kind} value={kind}>
                    {linkSearch[kind].label}
                  </option>
                ))}
              </select>
              <ReferenceSearch
                key={linkKinds.includes(linkKind) ? linkKind : linkKinds[0]}
                actions={actions}
                kind={linkKinds.includes(linkKind) ? linkKind : linkKinds[0]!}
                exclude={new Set(form.links.map((l) => l.id))}
                onPick={(r) =>
                  set("links", [
                    ...form.links,
                    { kind: linkKinds.includes(linkKind) ? linkKind : linkKinds[0]!, ...r },
                  ])
                }
              />
            </div>
          ) : (
            linkKinds.length === 0 && (
              <p className="record-caption">Your role cannot link events to other records.</p>
            )
          )}
        </fieldset>
      </fieldset>
      {/* The buttons are aria-disabled, not disabled, so the pressed one keeps focus. */}
      <div className="dialog-actions">
        <button
          className="quiet"
          type="button"
          aria-disabled={busy}
          onClick={() => busy || onCancel()}
        >
          Cancel
        </button>
        <button className="primary" aria-disabled={busy}>
          {busy ? "Saving…" : event ? "Save event" : "Create event"}
        </button>
        {error && (
          <p className="notice danger" role="alert">
            {error}
          </p>
        )}
      </div>
    </form>
  );
}
