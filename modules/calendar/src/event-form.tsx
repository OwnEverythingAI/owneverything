import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  EventRecord,
  EventResult,
  WorkspaceMember,
} from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import {
  browserTimeZone,
  errorText,
  localDay,
  timeZones,
  type Calendar,
} from "./web-shared.ts";

type Event = z.infer<typeof EventRecord>;
type LinkKind = "project" | "deal" | "ticket" | "document";
type Reference = { id: string; title: string | null };
type Frequency = "none" | "daily" | "weekly" | "monthly";

const weekdayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const reminderOptions: [string, string][] = [
  ["", "No reminder"],
  ["0", "At start"],
  ["5", "5 minutes before"],
  ["15", "15 minutes before"],
  ["30", "30 minutes before"],
  ["60", "1 hour before"],
  ["1440", "1 day before"],
];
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
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<{ id: string; title: string }[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!query.trim()) {
      setRows([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void actions
        .execute(source.action, source.input(query.trim()))
        .then((value) => {
          if (cancelled) return;
          const parsed = Rows.parse(value);
          const list = Array.isArray(parsed) ? parsed : parsed.rows;
          setRows(list.map((row) => ({ id: row.id, title: source.title(row) })));
          setError("");
        })
        .catch((cause) => {
          if (!cancelled) setError(errorText(cause));
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [actions, query, source]);
  return (
    <div className="calendar-reference-search">
      <input
        aria-label={`Find a ${source.label.toLowerCase()}`}
        placeholder={`Find a ${source.label.toLowerCase()}…`}
        value={query}
        maxLength={200}
        onChange={(event) => setQuery(event.target.value)}
      />
      {error && <p className="record-caption">Search unavailable: {error}</p>}
      {rows.filter((row) => !exclude.has(row.id)).length > 0 && (
        <ul>
          {rows
            .filter((row) => !exclude.has(row.id))
            .map((row) => (
              <li key={row.id}>
                <button
                  type="button"
                  onClick={() => {
                    onPick(row);
                    setQuery("");
                  }}
                >
                  {row.title}
                </button>
              </li>
            ))}
        </ul>
      )}
    </div>
  );
}

export interface EventFormProps {
  actions: ActionClient;
  calendars: Calendar[];
  event: Event | null;
  /** The day a new event starts on. */
  day?: string;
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
      <div className="calendar-form">
        <p>You cannot add events to any calendar you can see.</p>
        <div className="record-form-actions">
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
        <label className="calendar-check">
          <input
            type="checkbox"
            checked={form.allDay}
            onChange={(e) => set("allDay", e.target.checked)}
          />
          All day
        </label>
        <div className="calendar-form-pair">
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
        <div className="calendar-form-pair">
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
            list="calendar-time-zones"
            required
            value={form.timeZone}
            onChange={(e) => set("timeZone", e.target.value)}
          />
          <datalist id="calendar-time-zones">
            {zones.map((zone) => (
              <option key={zone} value={zone} />
            ))}
          </datalist>
        </label>
        <div className="calendar-form-pair">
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
        <label>
          Reminder on Home
          <select value={form.reminder} onChange={(e) => set("reminder", e.target.value)}>
            {reminderOptions.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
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
        <fieldset className="calendar-attendee-picker">
          <legend>Members attending</legend>
          {members.length === 0 && (
            <p className="record-caption">
              {actions.permissions.includes("member:read")
                ? "Loading members…"
                : "Your role cannot list workspace members."}
            </p>
          )}
          {members.map((m) => (
            <label key={m.id} className="calendar-check">
              <input
                type="checkbox"
                checked={form.members.includes(m.id)}
                onChange={(e) =>
                  set(
                    "members",
                    e.target.checked
                      ? [...form.members, m.id]
                      : form.members.filter((id) => id !== m.id),
                  )
                }
              />
              {m.name}
            </label>
          ))}
        </fieldset>
        {(canInviteContacts || form.contacts.length > 0) && (
          <fieldset className="calendar-attendee-picker">
            <legend>Contacts attending</legend>
            {form.contacts.map((c) => (
              <p key={c.id} className="calendar-chosen">
                <span>{c.title ?? "Contact"}</span>
                <button
                  className="danger"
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
        <fieldset className="calendar-attendee-picker">
          <legend>Linked records</legend>
          {form.links.map((l) => (
            <p key={`${l.kind}:${l.id}`} className="calendar-chosen">
              <span>
                <small>{linkSearch[l.kind].label}</small> {l.title ?? "Unavailable record"}
              </span>
              <button
                className="danger"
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
              <p className="record-caption">No linkable applications are available to your role.</p>
            )
          )}
        </fieldset>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <div className="record-form-actions">
        <button className="quiet" type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button className="primary" disabled={busy}>
          {busy ? "Saving…" : event ? "Save event" : "Create event"}
        </button>
      </div>
    </form>
  );
}
