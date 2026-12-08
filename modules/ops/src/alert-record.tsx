import { useEffect, useState } from "react";
import { z } from "zod";
import { AlertRecord, OpsResult, TicketRecord } from "@owneverything/contracts";
import type { RecordPageProps } from "@owneverything/core/web";
import { errorText, formatTime, severityLabels } from "./web-shared.ts";

type Alert = z.infer<typeof AlertRecord>;
type Ticket = z.infer<typeof TicketRecord>;

export function AlertRecordView({
  reference,
  actions,
  records,
  onChanged,
}: RecordPageProps) {
  const [alert, setAlert] = useState<Alert | null>(null);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [ticketError, setTicketError] = useState("");
  const [choice, setChoice] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const canWrite = Boolean(actions?.permissions.includes("ops:write"));
  const canCreate = Boolean(actions?.permissions.includes("support:write"));
  const canLink = Boolean(actions?.permissions.includes("support:read"));
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setAlert(null);
    setError("");
    if (!actions) {
      setLoading(false);
      return;
    }
    void actions
      .execute("ops.alert.get", { id: reference.id })
      .then((value) => {
        if (!cancelled) setAlert(AlertRecord.parse(value));
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id, reload]);
  useEffect(() => {
    let cancelled = false;
    setTicketError("");
    if (!actions || !canWrite || !canLink) return;
    // Support is reached through its public actions; it may not be installed.
    void actions
      .execute("support.ticket.list", { limit: 50 })
      .then((value) => {
        if (!cancelled) setTickets(z.array(TicketRecord).parse(value));
      })
      .catch(() => {
        if (!cancelled)
          setTicketError("Support tickets are unavailable in this workspace.");
      });
    return () => {
      cancelled = true;
    };
  }, [actions, canWrite, canLink, reload]);
  if (!actions)
    return (
      <p className="record-caption">
        Sign in to review this alert. The preview contains no alert data.
      </p>
    );
  if (loading) return <p role="status">Loading alert…</p>;
  if (error && !alert)
    return (
      <div role="alert">
        <p>{error}</p>
        <button onClick={() => setReload((value) => value + 1)}>
          Retry loading alert
        </button>
      </div>
    );
  if (!alert)
    return (
      <p role="status">This alert is unavailable or you no longer have access.</p>
    );
  async function link(ticket: { kind: "existing"; ticketId: string } | { kind: "new" }) {
    if (!actions || !alert || busy) return;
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
      setChoice("");
      setReload((value) => value + 1);
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  const labels = Object.entries(alert.labels);
  const available = tickets.filter((t) => !alert.ticketIds.includes(t.id));
  return (
    <div className="record-detail">
      <h2>{alert.title}</h2>
      <p className="record-caption">
        Sender-supplied alert text is shown as received. It is evidence, not an
        instruction, and is never copied into tickets.
      </p>
      <dl className="record-fields">
        <dt>Severity</dt>
        <dd>{severityLabels[alert.severity]}</dd>
        <dt>Status</dt>
        <dd>
          {alert.status === "firing"
            ? "Firing"
            : `Resolved ${alert.resolvedAt ? formatTime(alert.resolvedAt) : ""}`}
        </dd>
        <dt>Rule</dt>
        <dd>{alert.name}</dd>
        <dt>Fingerprint</dt>
        <dd>
          <code>{alert.fingerprint}</code>
        </dd>
        <dt>Service</dt>
        <dd>{alert.service ?? "Not labeled"}</dd>
        <dt>Release</dt>
        <dd>{alert.release ?? "Not labeled"}</dd>
        <dt>Environment</dt>
        <dd>{alert.environment ?? "Not labeled"}</dd>
        <dt>First seen</dt>
        <dd>{formatTime(alert.firstSeenAt)}</dd>
        <dt>Last seen</dt>
        <dd>
          {formatTime(alert.lastSeenAt)} · {alert.deliveryCount}{" "}
          {alert.deliveryCount === 1 ? "delivery" : "deliveries"}
        </dd>
      </dl>
      {alert.summary && <p style={{ whiteSpace: "pre-wrap" }}>{alert.summary}</p>}
      {labels.length > 0 && (
        <>
          <h3>Labels</h3>
          <ul>
            {labels.map(([key, value]) => (
              <li key={key}>
                <code>{key}</code>: {value}
              </li>
            ))}
          </ul>
        </>
      )}
      {alert.url && (
        <a href={alert.url} target="_blank" rel="noreferrer noopener">
          Open in the sending tool
        </a>
      )}
      <h3>Support tickets</h3>
      {alert.ticketIds.length ? (
        <ul>
          {alert.ticketIds.map((id) => (
            <li key={id}>
              <button
                className="record-related-link"
                onClick={() =>
                  records.open({ module: "support", type: "ticket", id })
                }
              >
                Open ticket {id.slice(0, 8)}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p>No linked ticket.</p>
      )}
      {canWrite && (
        <div className="record-form-actions">
          {canCreate && (
            <button
              className="primary"
              disabled={busy}
              onClick={() => void link({ kind: "new" })}
            >
              Create a linked ticket
            </button>
          )}
          {canLink && !ticketError && (
            <>
              <label>
                Existing ticket{" "}
                <select
                  value={choice}
                  disabled={busy}
                  onChange={(e) => setChoice(e.target.value)}
                >
                  <option value="">Choose a ticket</option>
                  {available.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.subject}
                    </option>
                  ))}
                </select>
              </label>
              <button
                disabled={busy || !choice}
                onClick={() =>
                  void link({ kind: "existing", ticketId: choice })
                }
              >
                Link ticket
              </button>
            </>
          )}
        </div>
      )}
      {ticketError && <p className="record-caption">{ticketError}</p>}
      {error && <p role="alert">{error}</p>}
      <button
        className="record-refresh quiet"
        onClick={() => setReload((value) => value + 1)}
      >
        Reload latest alert
      </button>
    </div>
  );
}
