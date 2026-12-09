import "./audit.css";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ClockCounterClockwise } from "@phosphor-icons/react/ClockCounterClockwise";
import { z } from "zod";
import {
  AuditConfigurationState,
  AuditEntryPage,
  AuditEventPage,
  PLUGIN_API_VERSION,
  RecordActivityPage,
  type AuditActor,
  type AuditEntry,
  type AuditEvent,
  type PluginManifest,
  type RecordReference,
} from "@owneverything/contracts";
import type {
  ActionClient,
  ModulePageProps,
  RecordNavigation,
  RecordPageProps,
  WebModule,
  WebRecordSection,
} from "@owneverything/core/web";

/**
 * The audit surface (ADR 0060). Core owns receipts, failed attempts and
 * outbox events and the `workspace.audit.*` read actions; this contribution
 * only lists what they return: action names, actors, times, outcomes and
 * record references, never payloads. Owners hold `audit:read`; every role
 * holds `record-activity:read` for the Activity section on records they can read.
 */
export const auditManifest: PluginManifest = {
  name: "audit",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Who did what, when, and with what outcome",
  entities: [],
  permissions: ["audit:read", "record-activity:read"],
  publishes: [],
  subscribes: [],
  actions: [],
};

type Entry = z.infer<typeof AuditEntry>;
type Event = z.infer<typeof AuditEvent>;
type Actor = z.infer<typeof AuditActor>;
const PAGE = 50;
const errorText = (e: unknown) =>
  e instanceof Error ? e.message : "Unable to load the audit trail";
const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  });
const short = (id: string) => (id.length > 12 ? `${id.slice(0, 8)}…` : id);

export function actorLabel(actor: Actor): string {
  if (actor.kind === "user") {
    const base = actor.name ?? `Former member ${short(actor.id)}`;
    return actor.personalAi
      ? `${base} · via ${actor.personalAi.name} (Personal AI)`
      : base;
  }
  if (actor.kind === "agent")
    return `Agent ${short(actor.id)}${actor.runId ? ` · run ${short(actor.runId)}` : ""}`;
  return `Service ${actor.id}`;
}
const OUTCOMES: Record<string, string> = {
  ok: "Succeeded",
  FORBIDDEN: "Refused: not permitted",
  NOT_FOUND: "Failed: not found",
  CONFLICT: "Failed: conflict",
  INVALID_INPUT: "Failed: invalid input",
  ERROR: "Failed: error",
};
const DELIVERY: Record<string, string> = {
  pending: "Pending delivery",
  delivered: "Delivered",
  deadLettered: "Delivery stopped",
};

function ReferenceLink({
  reference,
  records,
}: {
  reference: RecordReference;
  records?: RecordNavigation | undefined;
}) {
  const label = `${reference.module} ${reference.type} ${short(reference.id)}`;
  return records ? (
    <button type="button" className="record-link" onClick={() => records.open(reference)}>
      {label}
    </button>
  ) : (
    <span>{label}</span>
  );
}

function EntryRow({
  entry,
  records,
  onActor,
}: {
  entry: Entry;
  records?: RecordNavigation | undefined;
  onActor?: ((actor: Actor) => void) | undefined;
}) {
  return (
    <li className={`audit-row${entry.outcome === "ok" ? "" : " failed"}`}>
      <div className="audit-copy">
        <code>{entry.action}</code>
        <span>
          {onActor ? (
            <button type="button" className="record-link" onClick={() => onActor(entry.actor)}>
              {actorLabel(entry.actor)}
            </button>
          ) : (
            actorLabel(entry.actor)
          )}
          {" · "}
          <time dateTime={entry.at}>{when(entry.at)}</time>
          {" · "}
          <strong>{OUTCOMES[entry.outcome] ?? entry.outcome}</strong>
        </span>
        {(entry.records.length > 0 || entry.retryKeyHash) && (
          <small>
            {entry.records.map((r) => (
              <ReferenceLink key={`${r.module}.${r.type}.${r.id}`} reference={r} records={records} />
            ))}
            {entry.retryKeyHash && <span>retry key {entry.retryKeyHash}</span>}
          </small>
        )}
      </div>
    </li>
  );
}

function EventRow({
  event,
  onActor,
}: {
  event: Event;
  onActor?: ((actor: Actor) => void) | undefined;
}) {
  return (
    <li className={`audit-row event${event.delivery === "deadLettered" ? " failed" : ""}`}>
      <div className="audit-copy">
        <code>{event.type}</code>
        <span>
          {onActor ? (
            <button type="button" className="record-link" onClick={() => onActor(event.actor)}>
              {actorLabel(event.actor)}
            </button>
          ) : (
            actorLabel(event.actor)
          )}
          {" · "}
          <time dateTime={event.at}>{when(event.at)}</time>
          {" · "}
          <strong>{DELIVERY[event.delivery]}</strong>
        </span>
        <small>
          <span>aggregate {short(event.aggregateId)}</span>
          {event.attempts > 0 && <span>{event.attempts} delivery attempts</span>}
        </small>
      </div>
    </li>
  );
}

/** Keyset paging over one audit action; filters reset the list. */
function usePaged<T extends { id: string }>(
  actions: ActionClient,
  name: string,
  schema: z.ZodType<{ rows: T[]; next: string | null }>,
  input: Record<string, unknown>,
  refresh: number,
) {
  const [rows, setRows] = useState<T[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const epoch = useRef(0);
  const key = JSON.stringify(input);
  useEffect(() => {
    const token = ++epoch.current;
    setLoading(true);
    setError("");
    void actions
      .execute(name, { ...input, limit: PAGE })
      .then((value) => {
        if (token !== epoch.current) return;
        const page = schema.parse(value);
        setRows(page.rows);
        setNext(page.next);
      })
      .catch((cause) => {
        if (token !== epoch.current) return;
        setRows([]);
        setNext(null);
        setError(errorText(cause));
      })
      .finally(() => {
        if (token === epoch.current) setLoading(false);
      });
  }, [actions, name, key, refresh]);
  async function more() {
    if (!next || loading) return;
    const token = epoch.current;
    setLoading(true);
    try {
      const page = schema.parse(
        await actions.execute(name, { ...input, limit: PAGE, cursor: next }),
      );
      if (token !== epoch.current) return;
      setRows((old) => [...old, ...page.rows.filter((r) => !old.some((o) => o.id === r.id))]);
      setNext(page.next);
    } catch (cause) {
      if (token === epoch.current) setError(errorText(cause));
    } finally {
      if (token === epoch.current) setLoading(false);
    }
  }
  return { rows, next, loading, error, more };
}

const dayStart = (date: string) =>
  date ? new Date(`${date}T00:00:00`).toISOString() : undefined;

function Filters({ children }: { children: ReactNode }) {
  return <div className="notification-filters audit-filters">{children}</div>;
}

function AuditTrail({
  actions,
  records,
}: {
  actions: ActionClient;
  records?: RecordNavigation | undefined;
}) {
  const [view, setView] = useState<"actions" | "events">("actions");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [actorKind, setActorKind] = useState("");
  const [actor, setActor] = useState<Actor | null>(null);
  const [prefix, setPrefix] = useState("");
  const [outcome, setOutcome] = useState("");
  const [delivery, setDelivery] = useState("");
  const [refresh, setRefresh] = useState(0);
  const common = useMemo(() => {
    const start = dayStart(from);
    // The end date is inclusive in the form and exclusive in the action.
    const end = to
      ? new Date(new Date(`${to}T00:00:00`).getTime() + 86_400_000).toISOString()
      : undefined;
    return {
      ...(start ? { from: start } : {}),
      ...(end ? { to: end } : {}),
      ...(actor
        ? { actorKind: actor.kind, actorId: actor.id }
        : actorKind
          ? { actorKind }
          : {}),
    };
  }, [from, to, actorKind, actor]);
  const trimmed = prefix.trim();
  const validPrefix = /^[a-zA-Z0-9.-]*$/.test(trimmed);
  const entryInput = useMemo(
    () => ({
      ...common,
      ...(trimmed && validPrefix ? { actionPrefix: trimmed } : {}),
      ...(outcome ? { outcome } : {}),
    }),
    [common, trimmed, validPrefix, outcome],
  );
  const eventInput = useMemo(
    () => ({
      ...common,
      ...(trimmed && validPrefix ? { typePrefix: trimmed } : {}),
      ...(delivery ? { delivery } : {}),
    }),
    [common, trimmed, validPrefix, delivery],
  );
  const entries = usePaged(actions, "workspace.audit.list", AuditEntryPage, entryInput, refresh);
  const events = usePaged(actions, "workspace.audit.events", AuditEventPage, eventInput, refresh);
  const current = view === "actions" ? entries : events;
  const hasAuditFilters = Boolean(
    from ||
      to ||
      actor ||
      actorKind ||
      trimmed ||
      (view === "actions" ? outcome : delivery),
  );
  const drill = (a: Actor) => {
    setActor(a);
    setActorKind("");
  };

  return (
    <section className="notification-inbox audit-trail" aria-label="Audit trail">
      <div className="notification-toolbar">
        <div>
          <h2>{actor ? `What ${actorLabel(actor)} did` : "Audit trail"}</h2>
          <p>
            Committed changes, refused or failed attempts, and published events.
            Names, actors, times and outcomes only: inputs, results and event
            contents are never shown here.
          </p>
        </div>
        <button className="quiet" disabled={current.loading} onClick={() => setRefresh((v) => v + 1)}>
          Refresh
        </button>
      </div>
      <div className="view-tabs" role="tablist" aria-label="Audit view">
        {(["actions", "events"] as const).map((v) => (
          <button
            key={v}
            role="tab"
            aria-selected={view === v}
            className={`view-tab${view === v ? " active" : ""}`}
            onClick={() => setView(v)}
          >
            {v === "actions" ? "Actions" : "Events"}
          </button>
        ))}
      </div>
      <Filters>
        <label>
          From
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          Through
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        {actor ? (
          <p className="audit-actor-filter">
            Only {actorLabel(actor)}{" "}
            <button type="button" onClick={() => setActor(null)}>
              Show everyone
            </button>
          </p>
        ) : (
          <label>
            Actor
            <select value={actorKind} onChange={(e) => setActorKind(e.target.value)}>
              <option value="">Everyone</option>
              <option value="user">People</option>
              <option value="agent">Agents</option>
              <option value="service">Services</option>
            </select>
          </label>
        )}
        <label>
          {view === "actions" ? "Action starts with" : "Event type starts with"}
          <input
            value={prefix}
            placeholder={view === "actions" ? "support.ticket." : "support."}
            aria-invalid={!validPrefix}
            onChange={(e) => setPrefix(e.target.value)}
          />
        </label>
        {view === "actions" ? (
          <label>
            Outcome
            <select value={outcome} onChange={(e) => setOutcome(e.target.value)}>
              <option value="">All outcomes</option>
              <option value="ok">Succeeded</option>
              <option value="failed">Refused or failed</option>
            </select>
          </label>
        ) : (
          <label>
            Delivery
            <select value={delivery} onChange={(e) => setDelivery(e.target.value)}>
              <option value="">All states</option>
              <option value="pending">Pending</option>
              <option value="delivered">Delivered</option>
              <option value="deadLettered">Delivery stopped</option>
            </select>
          </label>
        )}
      </Filters>
      {!validPrefix && (
        <p className="record-caption">Use letters, digits, dots and dashes in the prefix.</p>
      )}
      {current.error && <p role="alert">{current.error}</p>}
      <ul className="notification-list audit-list" aria-label={view === "actions" ? "Actions" : "Events"}>
        {view === "actions"
          ? entries.rows.map((entry) => (
              <EntryRow key={entry.id} entry={entry} records={records} onActor={drill} />
            ))
          : events.rows.map((event) => (
              <EventRow key={event.id} event={event} onActor={drill} />
            ))}
      </ul>
      {!current.loading && !current.error && current.rows.length === 0 && (
        <div className="empty-state">
          <ClockCounterClockwise size={20} aria-hidden />
          <h3>
            {hasAuditFilters
              ? "Nothing matches these filters."
              : "No recorded actions or events yet."}
          </h3>
          <p>
            {hasAuditFilters
              ? "Widen the dates or clear a filter to see more of the trail."
              : "Every committed change, refused attempt and published event is listed here as it happens."}
          </p>
        </div>
      )}
      {current.loading && <p className="record-caption">Loading…</p>}
      {current.next && !current.loading && (
        <button onClick={() => void current.more()}>Show older</button>
      )}
    </section>
  );
}

const Retention = z.object({
  receiptRetentionDays: z.number().int().nullable(),
  eventRetentionDays: z.number().int().nullable(),
});

function RetentionSettings({ actions }: { actions: ActionClient }) {
  const [state, setState] = useState<z.infer<typeof AuditConfigurationState> | null>(null);
  const [receipts, setReceipts] = useState("");
  const [eventDays, setEventDays] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const key = useRef<string | null>(null);
  const canPublish = actions.permissions.includes("configuration:publish");
  async function load() {
    const value = AuditConfigurationState.parse(
      await actions.execute("workspace.audit.configuration.get", {}),
    );
    setState(value);
    setReceipts(value.content.receiptRetentionDays?.toString() ?? "");
    setEventDays(value.content.eventRetentionDays?.toString() ?? "");
  }
  useEffect(() => {
    void load().catch((e) => setMessage(errorText(e)));
  }, [actions]);
  async function save() {
    if (!state) return;
    setBusy(true);
    setMessage("");
    try {
      const content = Retention.parse({
        receiptRetentionDays: receipts.trim() ? Number(receipts) : null,
        eventRetentionDays: eventDays.trim() ? Number(eventDays) : null,
      });
      key.current ??= crypto.randomUUID();
      await actions.execute(
        "workspace.audit.configuration.publish",
        { content, expectedRevision: state.revision },
        key.current,
      );
      key.current = null;
      await load();
      setMessage("Retention saved. The hourly job applies it.");
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const describe = (days: number | null | undefined) =>
    days ? `${days} days` : "kept forever";
  return (
    <details className="notification-quiet audit-retention">
      <summary>Retention</summary>
      <p className="record-caption">
        Receipts: {describe(state?.content.receiptRetentionDays)}. Delivered
        events: {describe(state?.content.eventRetentionDays)}. Deleting a
        receipt also ends retry protection for its key, so a very late retry
        with that key would run again. Pending and stopped events are never
        deleted. Leave a field empty to keep everything.
      </p>
      {canPublish ? (
        <fieldset disabled={busy || !state}>
          <legend>Keep for (days, at least 30)</legend>
          <label>
            Receipts and failed attempts
            <input
              type="number"
              min={30}
              value={receipts}
              onChange={(e) => setReceipts(e.target.value)}
            />
          </label>
          <label>
            Delivered events
            <input
              type="number"
              min={30}
              value={eventDays}
              onChange={(e) => setEventDays(e.target.value)}
            />
          </label>
          <button type="button" onClick={() => void save()}>
            Save retention
          </button>
        </fieldset>
      ) : (
        <p className="record-caption">Only people who publish configuration can change retention.</p>
      )}
      {message && (
        <p role="status" className="record-caption">
          {message}
        </p>
      )}
    </details>
  );
}

function AuditPage({ actions, records }: ModulePageProps) {
  return (
    <section className="notifications-page audit-page" aria-labelledby="audit-title">
      <h1 id="audit-title">Audit</h1>
      {actions?.permissions.includes("audit:read") ? (
        <>
          <AuditTrail actions={actions} records={records} />
          <RetentionSettings actions={actions} />
        </>
      ) : (
        <div className="empty-state">
          <ClockCounterClockwise size={20} aria-hidden />
          <p className="record-caption">
            {actions
              ? "Only workspace owners can browse the audit trail. Records you can read show their own Activity."
              : "Sign in to a configured workspace to see its audit trail."}
          </p>
        </div>
      )}
    </section>
  );
}

/** The Activity section on a record panel: receipts and events for this record only. */
function RecordActivity({ reference, actions, records }: RecordPageProps) {
  if (!actions?.permissions.includes("record-activity:read"))
    return <p className="record-caption">Activity is not available for this role.</p>;
  return <LiveActivity reference={reference} actions={actions} records={records} />;
}
function LiveActivity({
  reference,
  actions,
  records,
}: {
  reference: RecordReference;
  actions: ActionClient;
  records: RecordNavigation;
}) {
  const input = useMemo(
    () => ({ record: { module: reference.module, type: reference.type, id: reference.id } }),
    [reference.module, reference.type, reference.id],
  );
  const page = usePaged(
    actions,
    "workspace.audit.forRecord",
    RecordActivityPage,
    input,
    records.revision,
  );
  return (
    <section className="audit-activity" aria-label="Record activity">
      <p className="record-caption">
        Who changed this record and which events it published. Contents are not shown.
      </p>
      {page.error && <p className="record-caption">Activity is unavailable: {page.error}</p>}
      <ul className="notification-list audit-list" aria-label="Activity">
        {page.rows.map((row) =>
          row.kind === "action" ? (
            <EntryRow key={row.id} entry={{ ...row, records: [] }} />
          ) : (
            <EventRow key={row.id} event={row} />
          ),
        )}
      </ul>
      {!page.loading && !page.error && page.rows.length === 0 && (
        <p className="record-caption">No recorded activity yet.</p>
      )}
      {page.loading && <p className="record-caption">Loading activity…</p>}
      {page.next && !page.loading && (
        <button onClick={() => void page.more()}>Show older activity</button>
      )}
    </section>
  );
}

const ACTIVITY_TARGETS = [
  { module: "projects", type: "task" },
  { module: "support", type: "ticket" },
  { module: "crm", type: "deal" },
  { module: "crm", type: "company" },
  { module: "documents", type: "document" },
  { module: "memory", type: "entry" },
] as const;

export const recordSections: readonly WebRecordSection[] = ACTIVITY_TARGETS.map(
  (target) => ({ target, title: "Activity", component: RecordActivity }),
);

export const webModule: WebModule = {
  manifest: auditManifest,
  title: "Audit",
  description: "Who did what, when, and with what outcome.",
  icon: ClockCounterClockwise,
  component: AuditPage,
  recordSections,
};
