import "./audit.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { Broadcast } from "@phosphor-icons/react/Broadcast";
import { ClockCounterClockwise } from "@phosphor-icons/react/ClockCounterClockwise";
import { FunnelSimple } from "@phosphor-icons/react/FunnelSimple";
import { GearSix } from "@phosphor-icons/react/GearSix";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Robot } from "@phosphor-icons/react/Robot";
import { Timer } from "@phosphor-icons/react/Timer";
import { X } from "@phosphor-icons/react/X";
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
import {
  formatDateTime,
  type ActionClient,
  type ModulePageProps,
  type RecordNavigation,
  type RecordPageProps,
  type WebModule,
  type WebRecordSection,
} from "@owneverything/core/web";
import { Avatar } from "@owneverything/ui";

/**
 * The audit surface (ADR 0060). Core owns receipts, failed attempts and
 * outbox events and the `workspace.audit.*` read actions; this contribution
 * only lists what they return: action names, actors, times, outcomes and
 * record references, never payloads. Owners hold `audit:read`; every role
 * holds `record-activity:read` for the Audit trail section on records they can read.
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
const short = (id: string) => (id.length > 12 ? `${id.slice(0, 8)}…` : id);

export function actorLabel(actor: Actor): string {
  if (actor.kind === "user") {
    const base = actor.name ?? `Former member ${short(actor.id)}`;
    if (actor.personalAi) {
      return `${base} · via ${actor.personalAi.name} (Personal AI)`;
    }
    if (actor.uiPlugin) {
      return `${base} · via UI Plugin ${short(actor.uiPlugin.pluginId)} (rev ${short(actor.uiPlugin.revisionId)})`;
    }
    return base;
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
const outcomeTone = (outcome: string) =>
  outcome === "ok" ? " success" : outcome === "FORBIDDEN" ? " warn" : " danger";
const DELIVERY: Record<string, string> = {
  pending: "Pending delivery",
  delivered: "Delivered",
  deadLettered: "Delivery stopped",
};
const DELIVERY_TONE: Record<string, string> = {
  pending: "",
  delivered: " success",
  deadLettered: " danger",
};

/** The list shows the minute; the exact second is in the tooltip. */
function When({ at }: { at: string }) {
  const exact = new Date(at).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "medium",
  });
  return (
    <time dateTime={at} title={exact}>
      {formatDateTime(at)}
    </time>
  );
}

function ReferenceLink({
  reference,
  records,
}: {
  reference: RecordReference;
  records?: RecordNavigation | undefined;
}) {
  const label = `${reference.type.replace(/^./, (c) => c.toUpperCase())} ${short(reference.id)}`;
  const title = `${reference.module} ${reference.type} ${reference.id}`;
  return records ? (
    <button
      type="button"
      className="audit-link"
      title={title}
      onClick={() => records.open(reference)}
    >
      {label}
    </button>
  ) : (
    <span title={title}>{label}</span>
  );
}

type ActorProps = {
  actor: Actor;
  /** Given in the trail, where choosing an actor filters the list to them. */
  onActor?: ((actor: Actor) => void) | undefined;
};

function ActorName({ actor, onActor }: ActorProps) {
  return onActor ? (
    <button type="button" className="audit-link" onClick={() => onActor(actor)}>
      {actorLabel(actor)}
    </button>
  ) : (
    <span>{actorLabel(actor)}</span>
  );
}

function ActorCell({ actor, onActor }: ActorProps) {
  return (
    <td className="audit-actor" title={actorLabel(actor)}>
      <span className="audit-actor-line">
        {actor.kind === "user" ? (
          <Avatar name={actor.name} size={18} />
        ) : actor.kind === "agent" ? (
          <Robot size={16} aria-hidden />
        ) : (
          <GearSix size={16} aria-hidden />
        )}
        <ActorName actor={actor} onActor={onActor} />
      </span>
    </td>
  );
}

/**
 * When and who, under the name: shown when the list is too narrow for those
 * columns. The time comes first because the actor is what may truncate.
 */
function Folded({ actor, onActor, at }: ActorProps & { at: string }) {
  return (
    <div className="audit-folded">
      <When at={at} />
      ·
      <ActorName actor={actor} onActor={onActor} />
    </div>
  );
}

function EntryRow({
  entry,
  records,
  onActor,
}: {
  entry: Entry;
  records?: RecordNavigation | undefined;
  onActor: (actor: Actor) => void;
}) {
  return (
    <tr>
      <td className="audit-name">
        <code>{entry.action}</code>
        <Folded actor={entry.actor} onActor={onActor} at={entry.at} />
      </td>
      <ActorCell actor={entry.actor} onActor={onActor} />
      <td className="audit-time">
        <When at={entry.at} />
      </td>
      <td className="audit-outcome">
        <span className={`badge${outcomeTone(entry.outcome)}`}>
          {OUTCOMES[entry.outcome] ?? entry.outcome}
        </span>
      </td>
      <td className="audit-records col-optional">
        {entry.records.map((r) => (
          <ReferenceLink key={`${r.module}.${r.type}.${r.id}`} reference={r} records={records} />
        ))}
      </td>
      <td className="audit-id audit-wide">{entry.retryKeyHash}</td>
    </tr>
  );
}

function EventRow({
  event,
  onActor,
}: {
  event: Event;
  onActor: (actor: Actor) => void;
}) {
  return (
    <tr>
      <td className="audit-name">
        <code>{event.type}</code>
        <Folded actor={event.actor} onActor={onActor} at={event.at} />
      </td>
      <ActorCell actor={event.actor} onActor={onActor} />
      <td className="audit-time">
        <When at={event.at} />
      </td>
      <td className="audit-outcome">
        <span className={`badge${DELIVERY_TONE[event.delivery]}`}>
          {DELIVERY[event.delivery]}
        </span>
      </td>
      <td className="audit-id audit-records col-optional" title={event.aggregateId}>
        {short(event.aggregateId)}
      </td>
      <td className="numeric audit-wide">{event.attempts}</td>
    </tr>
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

/**
 * People by default: background services record an action every few seconds,
 * which would bury what members and agents did.
 */
const DEFAULT_ACTOR_KIND = "user";

const NO_FILTERS = {
  from: "",
  to: "",
  actorKind: DEFAULT_ACTOR_KIND,
  actor: null as Actor | null,
  prefix: "",
  outcome: "",
  delivery: "",
};
type TrailFilters = typeof NO_FILTERS;

function AuditTrail({
  actions,
  records,
  view,
  filters,
  onFilters,
}: {
  actions: ActionClient;
  records?: RecordNavigation | undefined;
  view: "actions" | "events";
  /** Held by the page, so a visit to Retention does not reset them. */
  filters: TrailFilters;
  onFilters(next: TrailFilters): void;
}) {
  const { from, to, actorKind, actor, prefix, outcome, delivery } = filters;
  const set = (patch: Partial<TrailFilters>) => onFilters({ ...filters, ...patch });
  const setActor = (next: Actor | null) => set({ actor: next });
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
  const narrowed = Boolean(
    from || to || actor || trimmed || (view === "actions" ? outcome : delivery),
  );
  const noun = view === "actions" ? "actions" : "events";

  return (
    <>
      <header className="view-header">
        <div className="view-header-title">
          <h1>{view === "actions" ? "Actions" : "Events"}</h1>
          {!current.loading && !current.error && (
            <span className="count">
              {current.rows.length}
              {current.next ? "+" : ""}
            </span>
          )}
        </div>
        <div className="toolbar-actions">
          {/* Busy, not disabled, so the button keeps focus while the list reloads. */}
          <button
            className="quiet"
            aria-disabled={current.loading}
            aria-busy={current.loading}
            onClick={() => {
              if (!current.loading) setRefresh((v) => v + 1);
            }}
          >
            Refresh
          </button>
        </div>
      </header>
      <div className="view-toolbar">
        <div className="view-toolbar-group">
          <label className="search">
            <MagnifyingGlass size={14} aria-hidden />
            <input
              type="search"
              aria-label={view === "actions" ? "Action starts with" : "Event type starts with"}
              value={prefix}
              placeholder={view === "actions" ? "Action starts with…" : "Event type starts with…"}
              aria-invalid={!validPrefix}
              onChange={(e) => set({ prefix: e.target.value })}
            />
          </label>
          {actor ? (
            <span className="audit-actor-filter">
              Only {actorLabel(actor)}
              <button
                type="button"
                className="icon-button"
                aria-label="Clear actor filter"
                title="Clear actor filter"
                onClick={() => setActor(null)}
              >
                <X size={14} aria-hidden />
              </button>
            </span>
          ) : (
            <label className="select-prefixed">
              <span>Actor</span>
              <select
                className="quiet"
                value={actorKind}
                onChange={(e) => set({ actorKind: e.target.value })}
              >
                <option value="user">People</option>
                <option value="agent">Agents</option>
                <option value="service">Background services</option>
                <option value="">Everyone</option>
              </select>
            </label>
          )}
          {view === "actions" ? (
            <select
              aria-label="Outcome"
              className={`quiet${outcome ? " is-active" : ""}`}
              value={outcome}
              onChange={(e) => set({ outcome: e.target.value })}
            >
              <option value="">All outcomes</option>
              <option value="ok">Succeeded</option>
              <option value="failed">Refused or failed</option>
            </select>
          ) : (
            <select
              aria-label="Delivery"
              className={`quiet${delivery ? " is-active" : ""}`}
              value={delivery}
              onChange={(e) => set({ delivery: e.target.value })}
            >
              <option value="">All delivery states</option>
              <option value="pending">Pending</option>
              <option value="delivered">Delivered</option>
              <option value="deadLettered">Delivery stopped</option>
            </select>
          )}
        </div>
        <div className="view-toolbar-group">
          <label className="select-prefixed audit-date">
            <span>From</span>
            <input
              type="date"
              className={from ? undefined : "audit-date-unset"}
              value={from}
              onChange={(e) => set({ from: e.target.value })}
            />
          </label>
          <label className="select-prefixed audit-date">
            <span>Through</span>
            <input
              type="date"
              className={to ? undefined : "audit-date-unset"}
              value={to}
              onChange={(e) => set({ to: e.target.value })}
            />
          </label>
        </div>
      </div>
      {!validPrefix && (
        <p className="notice warn" role="status">
          Use letters, digits, dots and dashes in the prefix.
        </p>
      )}
      {current.error && (
        <p className="notice danger" role="alert">
          {current.error}
        </p>
      )}
      <div className="view-body" aria-busy={current.loading}>
        {current.rows.length > 0 &&
          (view === "actions" ? (
            <table className="list-table audit-table" aria-label="Actions">
              <thead>
                <tr>
                  <th>Action</th>
                  <th className="audit-actor">Actor</th>
                  <th className="audit-time">Time</th>
                  <th className="audit-outcome">Outcome</th>
                  <th className="audit-records col-optional">Records</th>
                  <th className="audit-wide">Retry key</th>
                </tr>
              </thead>
              <tbody>
                {entries.rows.map((entry) => (
                  <EntryRow key={entry.id} entry={entry} records={records} onActor={setActor} />
                ))}
              </tbody>
            </table>
          ) : (
            <table className="list-table audit-table" aria-label="Events">
              <thead>
                <tr>
                  <th>Event</th>
                  <th className="audit-actor">Actor</th>
                  <th className="audit-time">Time</th>
                  <th className="audit-outcome">Delivery</th>
                  <th className="audit-records col-optional">Record ID</th>
                  <th className="numeric audit-wide">Attempts</th>
                </tr>
              </thead>
              <tbody>
                {events.rows.map((event) => (
                  <EventRow key={event.id} event={event} onActor={setActor} />
                ))}
              </tbody>
            </table>
          ))}
        {current.loading && current.rows.length === 0 && (
          <p className="module-status" role="status">
            Loading {noun}…
          </p>
        )}
        {!current.loading && !current.error && current.rows.length === 0 && (
          <div className="empty-state">
            {narrowed || actorKind !== DEFAULT_ACTOR_KIND ? (
              <>
                <FunnelSimple size={20} aria-hidden />
                <h2>No {noun} match these filters</h2>
                <p>Widen the dates or clear a filter to see more of the trail.</p>
                <button className="quiet" onClick={() => onFilters(NO_FILTERS)}>
                  Clear filters
                </button>
              </>
            ) : (
              <>
                <ClockCounterClockwise size={20} aria-hidden />
                <h2>No {noun} by people yet</h2>
                <p>
                  {view === "actions"
                    ? "Every committed change and refused or failed attempt is listed here as it happens."
                    : "Every published event is listed here as it happens."}{" "}
                  Choose another actor to see what agents and background
                  services did.
                </p>
              </>
            )}
          </div>
        )}
      </div>
      <div className="view-footer">
        <span>
          Names, actors, times and outcomes only. Inputs, results and event
          contents are never shown.
        </span>
        {current.next && (
          <button className="quiet" aria-disabled={current.loading} onClick={() => void current.more()}>
            Load more
          </button>
        )}
      </div>
    </>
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
  const [failed, setFailed] = useState(false);
  const key = useRef<string | null>(null);
  const canPublish = actions.permissions.includes("configuration:publish");
  const fail = (e: unknown) => {
    setFailed(true);
    setMessage(errorText(e));
  };
  async function load() {
    const value = AuditConfigurationState.parse(
      await actions.execute("workspace.audit.configuration.get", {}),
    );
    setState(value);
    setReceipts(value.content.receiptRetentionDays?.toString() ?? "");
    setEventDays(value.content.eventRetentionDays?.toString() ?? "");
  }
  useEffect(() => {
    void load().catch(fail);
  }, [actions]);
  async function save() {
    if (!state) return;
    setBusy(true);
    setMessage("");
    setFailed(false);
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
      fail(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <header className="view-header">
        <div className="view-header-title">
          <h1>Retention</h1>
        </div>
      </header>
      <div className="view-body reading narrow">
        <form
          className="module-section audit-retention"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="module-section-heading">
            <div>
              <h2>Days to keep</h2>
              <p>
                At least 30 days. Leave a field empty to keep everything.
                Pending and stopped events are never deleted.
              </p>
            </div>
          </div>
          <fieldset
            className="record-fields record-field-pair"
            disabled={busy || !state || !canPublish}
          >
            <label>
              Receipts and failed attempts
              <input
                type="number"
                min={30}
                placeholder="Kept forever"
                value={receipts}
                onChange={(e) => setReceipts(e.target.value)}
              />
            </label>
            <label>
              Delivered events
              <input
                type="number"
                min={30}
                placeholder="Kept forever"
                value={eventDays}
                onChange={(e) => setEventDays(e.target.value)}
              />
            </label>
          </fieldset>
          <p className="notice warn">
            Deleting a receipt also ends retry protection for its key, so a
            very late retry with that key would run again.
          </p>
          {message && (
            <p
              role={failed ? "alert" : "status"}
              className={`notice ${failed ? "danger" : "success"}`}
            >
              {message}
            </p>
          )}
          {canPublish ? (
            <div className="dialog-actions">
              <button className="primary" disabled={busy || !state}>
                Save retention
              </button>
            </div>
          ) : (
            <p className="record-caption">
              Only people who publish configuration can change retention.
            </p>
          )}
        </form>
      </div>
    </>
  );
}

const VIEWS = [
  ["actions", "Actions", ClockCounterClockwise],
  ["events", "Events", Broadcast],
  ["retention", "Retention", Timer],
] as const;

function AuditPage({ actions, records, viewState, navigation }: ModulePageProps) {
  const [localView, setLocalView] = useState<unknown>("actions");
  const [filters, setFilters] = useState(NO_FILTERS);
  if (!actions)
    return (
      <section className="module-page" aria-labelledby="audit-title">
        <div className="page-heading">
          <div>
            <h1 id="audit-title">Audit</h1>
            <p>Who did what, when, and with what outcome.</p>
          </div>
        </div>
        <div className="empty-state">
          <ClockCounterClockwise size={20} aria-hidden />
          <h2>This preview has no audit trail</h2>
          <p>Sign in to a configured workspace to see its audit trail.</p>
        </div>
      </section>
    );
  if (!actions.permissions.includes("audit:read"))
    return (
      <section className="module-page" aria-labelledby="audit-title">
        {navigation?.render(
          <nav className="side-nav-group" aria-label="Audit views">
            <a className="side-nav-item" href="/audit" aria-current="page">
              <ClockCounterClockwise size={16} aria-hidden />
              <span>Audit trail</span>
            </a>
          </nav>,
        )}
        <div className="view-body">
          <div className="empty-state page-message">
            <ClockCounterClockwise size={20} aria-hidden />
            <h1 id="audit-title">The audit trail is for workspace owners</h1>
            <p>
              Only workspace owners can browse the audit trail. Records you can
              read show their own audit trail.
            </p>
          </div>
        </div>
      </section>
    );
  const requested = viewState ? viewState.value["view"] : localView;
  const [view] = VIEWS.find(([value]) => value === requested) ?? VIEWS[0];
  const item = ([value, label, Icon]: (typeof VIEWS)[number]) => (
    <button
      key={value}
      type="button"
      className="side-nav-item"
      aria-current={view === value ? "page" : undefined}
      onClick={() => {
        if (viewState) viewState.replace(value === "actions" ? {} : { view: value });
        else setLocalView(value);
        navigation?.close();
      }}
    >
      <Icon size={16} aria-hidden />
      <span>{label}</span>
    </button>
  );
  const nav = (
    <nav aria-label="Audit views">
      <div className="side-nav-group">
        <p className="side-nav-label">Trail</p>
        {VIEWS.slice(0, 2).map(item)}
      </div>
      <div className="side-nav-group">
        <p className="side-nav-label">Settings</p>
        {item(VIEWS[2])}
      </div>
    </nav>
  );
  return (
    <section className="module-page audit-page" aria-label="Audit trail">
      {navigation?.render(nav)}
      {view === "retention" ? (
        <RetentionSettings actions={actions} />
      ) : (
        <AuditTrail
          actions={actions}
          records={records}
          view={view}
          filters={filters}
          onFilters={setFilters}
        />
      )}
    </section>
  );
}

/** The Audit trail section on a record panel: receipts and events for this record only. */
function RecordActivity({ reference, actions, records }: RecordPageProps) {
  if (!actions?.permissions.includes("record-activity:read"))
    return <p className="record-caption">The audit trail is not available for this role.</p>;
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
      {page.rows.length > 0 && (
        <div className="table-scroll">
          <table className="list-table audit-table" aria-label="Activity">
            <thead>
              <tr>
                <th>Action or event</th>
                <th className="audit-actor">Actor</th>
                <th className="audit-outcome">Outcome</th>
                <th className="audit-time">Time</th>
              </tr>
            </thead>
            <tbody>
              {page.rows.map((row) => (
                <tr key={row.id} className={row.kind === "event" ? "audit-event" : undefined}>
                  <td className="audit-name">
                    <code>{row.kind === "action" ? row.action : row.type}</code>
                    {row.kind === "event" && <small>event</small>}
                    <Folded actor={row.actor} at={row.at} />
                  </td>
                  <ActorCell actor={row.actor} />
                  <td className="audit-outcome">
                    {row.kind === "action" ? (
                      <span className={`badge${outcomeTone(row.outcome)}`}>
                        {OUTCOMES[row.outcome] ?? row.outcome}
                      </span>
                    ) : (
                      <span className={`badge${DELIVERY_TONE[row.delivery]}`}>
                        {DELIVERY[row.delivery]}
                      </span>
                    )}
                  </td>
                  <td className="audit-time">
                    <When at={row.at} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!page.loading && !page.error && page.rows.length === 0 && (
        <p className="module-empty">No recorded activity yet.</p>
      )}
      {page.loading && page.rows.length === 0 && (
        <p className="module-status" role="status">
          Loading activity…
        </p>
      )}
      {page.next && (
        <button className="quiet" aria-disabled={page.loading} onClick={() => void page.more()}>
          Load more
        </button>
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
  (target) => ({ target, title: "Audit trail", component: RecordActivity }),
);

export const webModule: WebModule = {
  manifest: auditManifest,
  title: "Audit",
  description: "Who did what, when, and with what outcome.",
  icon: ClockCounterClockwise,
  component: AuditPage,
  layout: "workspace",
  recordSections,
};
