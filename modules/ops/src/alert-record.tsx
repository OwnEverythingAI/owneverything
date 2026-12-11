import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { ArrowsClockwise } from "@phosphor-icons/react/ArrowsClockwise";
import { Fragment, useEffect, useState } from "react";
import { z } from "zod";
import {
  AlertRecord,
  AlertSource,
  OpsResult,
  TicketRecord,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  isUnavailable,
  type RecordPageProps,
} from "@owneverything/core/web";
import { Combobox, Owen } from "@owneverything/ui";
import { SeverityBadge, StatusBadge, type Alert } from "./alert-table.tsx";

type Ticket = z.infer<typeof TicketRecord>;

/** Labels the alert already shows as Service, Release and Environment. */
const recognized = ["service", "release", "environment"];
/** A workflow status key as words: `waiting_on_customer` reads "Waiting on customer". */
const statusLabel = (key: string) =>
  key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, " ");

/** A recognized label the sender did not set. */
const labeled = (value: string | null) =>
  value ?? <span className="ops-unset">Not labeled</span>;

export function AlertRecordView({
  reference,
  actions,
  records,
  presentation,
  onChanged,
  onUnavailable,
}: RecordPageProps) {
  const [loaded, setLoaded] = useState<Alert | null>(null);
  const [sourceName, setSourceName] = useState<Record<string, string>>({});
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [linked, setLinked] = useState<Record<string, Ticket>>({});
  const [ticketError, setTicketError] = useState("");
  const [ticketQuery, setTicketQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const canWrite = Boolean(actions?.permissions.includes("ops:write"));
  const canCreate = Boolean(actions?.permissions.includes("support:write"));
  const canLink = Boolean(actions?.permissions.includes("support:read"));
  // A reload keeps the alert on screen; another record never shows this one.
  const alert = loaded?.id === reference.id ? loaded : null;
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError("");
    setError("");
    if (!actions) {
      setLoading(false);
      return;
    }
    void actions
      .execute("ops.alert.get", { id: reference.id })
      .then((value) => {
        if (cancelled) return;
        setLoaded(AlertRecord.parse(value));
        onUnavailable?.(false);
      })
      .catch((cause) => {
        if (cancelled) return;
        setLoadError(errorText(cause));
        // Only a missing alert or missing access: another failure may pass.
        if (isUnavailable(cause)) onUnavailable?.();
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id, reload, onUnavailable]);
  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    // The Source row appears once the names load; without them it is left out.
    void actions
      .execute("ops.source.list", {})
      .then((value) => {
        if (cancelled) return;
        const sources = z.array(AlertSource).parse(value);
        setSourceName(Object.fromEntries(sources.map((s) => [s.id, s.name])));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [actions]);
  const linkedIds = alert?.ticketIds.join(",") ?? "";
  useEffect(() => {
    if (!actions || !canLink || !linkedIds) return;
    let cancelled = false;
    // Each linked ticket is read by ID. One that cannot be read (Support is
    // not installed, or the ticket is private) keeps its plain reference.
    for (const id of linkedIds.split(","))
      void actions
        .execute("support.ticket.get", { id })
        .then((value) => {
          const ticket = TicketRecord.parse(value);
          if (!cancelled) setLinked((known) => ({ ...known, [id]: ticket }));
        })
        .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [actions, canLink, linkedIds, reload]);
  useEffect(() => {
    let cancelled = false;
    setTicketError("");
    if (!actions || !canWrite || !canLink) return;
    const query = ticketQuery.trim();
    // Support is reached through its public actions; it may not be installed.
    // It does the searching, so a ticket beyond the first 50 can be found.
    const timer = setTimeout(
      () =>
        void actions
          .execute("support.ticket.list", {
            limit: 50,
            ...(query ? { query } : {}),
          })
          .then((value) => {
            if (!cancelled) setTickets(z.array(TicketRecord).parse(value));
          })
          .catch(() => {
            if (!cancelled)
              setTicketError("Support tickets are unavailable in this workspace.");
          }),
      query ? 200 : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [actions, canWrite, canLink, reload, ticketQuery]);
  if (!actions)
    return (
      <p className="record-caption">
        Sign in to review this alert. The preview contains no alert data.
      </p>
    );
  if (!alert && loading)
    return (
      <p role="status" className="module-status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading alert…
      </p>
    );
  if (!alert && loadError) {
    // On its own page the message is the page's title.
    const full = presentation === "full";
    const Message = full ? "h1" : "h3";
    return (
      <div
        className={full ? "empty-state page-message" : "empty-state"}
        role="alert"
      >
        <Message>This alert did not load</Message>
        <p>{loadError}</p>
        <button
          className="quiet"
          onClick={() => setReload((value) => value + 1)}
        >
          Retry loading alert
        </button>
      </div>
    );
  }
  if (!alert)
    return (
      <p className="notice" role="status">
        This alert is unavailable or you no longer have access.
      </p>
    );
  async function link(ticket: { kind: "existing"; ticketId: string } | { kind: "new" }) {
    if (!actions || !alert || busy || loading) return;
    setBusy(true);
    setError("");
    try {
      OpsResult.parse(
        await actions.execute(
          "ops.alert.linkTicket",
          { id: alert.id, expectedVersion: alert.version, ticket },
          // Deterministic per version and choice, so a lost response can be retried safely.
          `ops-link:${alert.id}:${alert.version}:${ticket.kind === "existing" ? ticket.ticketId : "new"}`,
        ),
      );
      setReload((value) => value + 1);
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  // The full page has no other heading; the panel already has a title above.
  const [Title, Heading] =
    presentation === "full" ? (["h1", "h2"] as const) : (["h3", "h4"] as const);
  const labels = Object.entries(alert.labels).filter(
    ([key]) => !recognized.includes(key),
  );
  const available = tickets.filter((t) => !alert.ticketIds.includes(t.id));
  // The loaded version must be current before another link is sent. Waiting
  // buttons are aria-disabled, not disabled, so the pressed one keeps focus.
  const waiting = busy || loading;
  return (
    <div className="ops-alert">
      <div className="ops-alert-heading">
        <Title>{alert.title}</Title>
        <button
          className="icon-button"
          aria-label="Reload alert"
          title="Reload alert"
          aria-disabled={loading}
          onClick={() => loading || setReload((value) => value + 1)}
        >
          <ArrowsClockwise size={16} aria-hidden="true" />
        </button>
      </div>
      {loadError && (
        <p className="notice danger" role="alert">
          {loadError}
        </p>
      )}
      <dl className="record-properties">
        <dt>Severity</dt>
        <dd>
          <SeverityBadge severity={alert.severity} />
        </dd>
        <dt>Status</dt>
        <dd>
          <StatusBadge status={alert.status} />
          {alert.resolvedAt && (
            <>
              {" "}
              <time dateTime={alert.resolvedAt}>
                {formatDateTime(alert.resolvedAt)}
              </time>
            </>
          )}
        </dd>
        {sourceName[alert.sourceId] && (
          <>
            <dt>Source</dt>
            <dd>{sourceName[alert.sourceId]}</dd>
          </>
        )}
        <dt>Rule</dt>
        <dd>{alert.name}</dd>
        <dt>Fingerprint</dt>
        <dd>
          <code>{alert.fingerprint}</code>
        </dd>
        <dt>Service</dt>
        <dd>{labeled(alert.service)}</dd>
        <dt>Release</dt>
        <dd>{labeled(alert.release)}</dd>
        <dt>Environment</dt>
        <dd>{labeled(alert.environment)}</dd>
        <dt>First seen</dt>
        <dd>
          <time dateTime={alert.firstSeenAt}>
            {formatDateTime(alert.firstSeenAt)}
          </time>
        </dd>
        <dt>Last seen</dt>
        <dd>
          <time dateTime={alert.lastSeenAt}>
            {formatDateTime(alert.lastSeenAt)}
          </time>{" "}
          · {alert.deliveryCount.toLocaleString("en-US")}{" "}
          {alert.deliveryCount === 1 ? "delivery" : "deliveries"}
        </dd>
      </dl>
      {alert.summary && (
        <>
          <blockquote className="ops-alert-text">{alert.summary}</blockquote>
          <p className="record-caption">
            Sender text, shown as received. It is never copied into tickets.
          </p>
        </>
      )}
      {alert.url && (
        <a
          className="button-link"
          href={alert.url}
          target="_blank"
          rel="noreferrer noopener"
        >
          Open in the sending tool
          <ArrowSquareOut size={14} aria-hidden="true" />
        </a>
      )}
      {labels.length > 0 && (
        <section className="task-relations" aria-label="Other labels">
          <Heading>Other labels</Heading>
          <dl className="record-properties ops-alert-labels">
            {labels.map(([key, value]) => (
              <Fragment key={key}>
                <dt>{key}</dt>
                <dd>{value}</dd>
              </Fragment>
            ))}
          </dl>
        </section>
      )}
      <section className="task-relations" aria-label="Support tickets">
        <Heading>Support tickets</Heading>
        {alert.ticketIds.length ? (
          <ul>
            {alert.ticketIds.map((id) => (
              <li key={id}>
                <button
                  type="button"
                  className="record-related-link"
                  onClick={() =>
                    records.open({ module: "support", type: "ticket", id })
                  }
                >
                  {linked[id] ? (
                    <>
                      <span>{linked[id].subject}</span>{" "}
                      <small>{statusLabel(linked[id].status)}</small>
                    </>
                  ) : (
                    <>
                      Ticket{" "}
                      <span className="task-identifier">{id.slice(0, 8)}</span>
                    </>
                  )}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="record-caption">No linked ticket.</p>
        )}
        {canWrite && (canCreate || (canLink && !ticketError)) && (
          <div className="ops-ticket-actions">
            {canCreate && (
              <button
                className={alert.ticketIds.length ? "quiet" : "primary"}
                aria-disabled={waiting}
                onClick={() => void link({ kind: "new" })}
              >
                Create a linked ticket
              </button>
            )}
            {canLink && !ticketError && (
              <Combobox
                ariaLabel="Link an existing ticket"
                searchPlaceholder="Search tickets…"
                emptyText="No matching ticket."
                disabled={waiting}
                options={available.map((t) => ({ value: t.id, label: t.subject }))}
                value={null}
                onChange={(id) => {
                  if (typeof id === "string")
                    void link({ kind: "existing", ticketId: id });
                }}
                onQueryChange={setTicketQuery}
                renderTrigger={() => (
                  <button type="button" className="quiet" aria-disabled={waiting}>
                    Link an existing ticket
                  </button>
                )}
              />
            )}
          </div>
        )}
        {ticketError && <p className="record-caption">{ticketError}</p>}
        {error && (
          <p className="notice danger" role="alert">
            {error}
          </p>
        )}
      </section>
    </div>
  );
}
