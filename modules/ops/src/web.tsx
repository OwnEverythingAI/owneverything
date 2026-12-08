import "./ops.css";
import { Siren } from "@phosphor-icons/react/Siren";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { AlertPage, AlertSource, OpsResult } from "@owneverything/contracts";
import type {
  ActionClient,
  ModulePageProps,
  WebModule,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";
import { AlertRecordView } from "./alert-record.tsx";
import { OpsHome } from "./home.tsx";
import {
  errorText,
  formatTime,
  severities,
  severityLabels,
} from "./web-shared.ts";

type Alert = z.infer<typeof AlertPage>["rows"][number];
type Source = z.infer<typeof AlertSource>;
type Filters = { severity: string; status: string; sourceId: string };
const PAGE = 50;

function OpsPage(props: ModulePageProps) {
  return (
    <section className="module-page ops-page" aria-labelledby="ops-title">
      <div className="page-heading">
        <div>
          <h1 id="ops-title">Ops alerts</h1>
          <p>
            Alerts recorded from signed webhooks, with links to Support
            tickets. No dashboards, charts or stored telemetry.
          </p>
        </div>
      </div>
      {props.actions ? (
        <LiveOps {...props} actions={props.actions} />
      ) : (
        <p>
          Sign in to review recorded alerts. This preview contains no alert
          data.
        </p>
      )}
    </section>
  );
}

function LiveOps({
  actions,
  records,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [filters, setFilters] = useState<Filters>({
    severity: "",
    status: "firing",
    sourceId: "",
  });
  const [sources, setSources] = useState<Source[]>([]);
  const [rows, setRows] = useState<Alert[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<Source | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const epoch = useRef(0);
  const canConfigure = actions.permissions.includes("ops:configure");
  const query = (after?: string) => ({
    limit: PAGE,
    ...(filters.severity ? { severity: filters.severity } : {}),
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.sourceId ? { sourceId: filters.sourceId } : {}),
    ...(after ? { cursor: after } : {}),
  });
  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("ops.source.list", {})
      .then((value) => {
        if (!cancelled) setSources(z.array(AlertSource).parse(value));
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, revision]);
  useEffect(() => {
    const current = ++epoch.current;
    setRows([]);
    setCursor(null);
    setError("");
    setBusy(true);
    void actions
      .execute("ops.alert.list", query())
      .then((value) => {
        if (current !== epoch.current) return;
        const page = AlertPage.parse(value);
        setRows(page.rows);
        setCursor(page.nextCursor);
      })
      .catch((cause) => {
        if (current === epoch.current) setError(errorText(cause));
      })
      .finally(() => {
        if (current === epoch.current) setBusy(false);
      });
    return () => {
      epoch.current++;
    };
  }, [actions, filters, revision, records?.revision]);
  async function more() {
    if (!cursor || busy) return;
    const current = epoch.current;
    setBusy(true);
    try {
      const page = AlertPage.parse(
        await actions.execute("ops.alert.list", query(cursor)),
      );
      if (current !== epoch.current) return;
      setRows((previous) => [
        ...previous,
        ...page.rows.filter((row) => !previous.some((old) => old.id === row.id)),
      ]);
      setCursor(page.nextCursor);
    } catch (cause) {
      if (current === epoch.current) setError(errorText(cause));
    } finally {
      if (current === epoch.current) setBusy(false);
    }
  }
  const sourceName = (id: string) =>
    sources.find((s) => s.id === id)?.name ?? "Unknown source";
  const select = (field: keyof Filters) => (e: { target: { value: string } }) =>
    setFilters((previous) => ({ ...previous, [field]: e.target.value }));
  return (
    <>
      <div className="module-toolbar">
        <label>
          Severity{" "}
          <select value={filters.severity} onChange={select("severity")}>
            <option value="">Any severity</option>
            {[...severities].reverse().map((s) => (
              <option key={s} value={s}>
                {severityLabels[s]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Status{" "}
          <select value={filters.status} onChange={select("status")}>
            <option value="">Any status</option>
            <option value="firing">Firing</option>
            <option value="resolved">Resolved</option>
          </select>
        </label>
        <label>
          Source{" "}
          <select value={filters.sourceId} onChange={select("sourceId")}>
            <option value="">All sources</option>
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <button className="quiet" disabled={busy} onClick={() => setRevision((v) => v + 1)}>
          Refresh alerts
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {busy && (
        <p role="status" className="module-status">
          Loading alerts…
        </p>
      )}
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Alert</th>
              <th>Severity</th>
              <th>Status</th>
              <th>Source</th>
              <th>Last seen</th>
              <th>Deliveries</th>
              <th>Ticket</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <button
                    className="record-link"
                    disabled={!records}
                    onClick={() =>
                      records?.open({ module: "ops", type: "alert", id: row.id })
                    }
                  >
                    {row.title}
                  </button>
                </td>
                <td>{severityLabels[row.severity]}</td>
                <td>{row.status === "firing" ? "Firing" : "Resolved"}</td>
                <td>{sourceName(row.sourceId)}</td>
                <td>{formatTime(row.lastSeenAt)}</td>
                <td>{row.deliveryCount}</td>
                <td>{row.ticketIds.length ? "Linked" : "None"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && !busy && (
        <p className="module-empty">No recorded alerts match these filters.</p>
      )}
      {cursor && (
        <div className="module-section-footer">
          <button disabled={busy} onClick={() => void more()}>
            More alerts
          </button>
        </div>
      )}
      <section className="module-section" aria-labelledby="ops-sources-title">
      <div className="module-section-heading">
        <div>
          <h2 id="ops-sources-title">Alert sources</h2>
          <p>
            Each source is one signed endpoint. Its secret is set in server
            configuration by the operator; adding a source here does not
            configure a sender.
          </p>
        </div>
      </div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Source</th>
              <th>Key</th>
              <th>Accepting</th>
              <th>Automatic tickets</th>
              {canConfigure && <th>Settings</th>}
            </tr>
          </thead>
          <tbody>
            {sources.map((s) => (
              <tr key={s.id}>
                <td>{s.name}</td>
                <td>
                  <code>{s.key}</code>
                </td>
                <td>{s.enabled ? "Yes" : "Disabled"}</td>
                <td>
                  {s.autoTicket
                    ? `${severityLabels[s.ticketSeverity]} and above`
                    : "Off: a person links tickets"}
                </td>
                {canConfigure && (
                  <td>
                    <button
                      onClick={() => {
                        setEditing(s);
                        dialog.current?.showModal();
                      }}
                    >
                      Edit {s.name}
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!sources.length && (
        <p className="module-empty">No alert sources yet.</p>
      )}
      {canConfigure && (
        <div className="module-section-footer">
          <button
            onClick={() => {
              setEditing(null);
              dialog.current?.showModal();
            }}
          >
            Add an alert source
          </button>
        </div>
      )}
      </section>
      <Dialog
        ref={dialog}
        aria-label={editing ? "Edit alert source" : "Add an alert source"}
        aria-busy={busy}
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
      >
        <SourceForm
          key={editing ? `${editing.id}:${editing.version}` : "new"}
          actions={actions}
          source={editing}
          onDone={(saved) => {
            dialog.current?.close();
            if (saved) setRevision((v) => v + 1);
          }}
        />
      </Dialog>
    </>
  );
}

function SourceForm({
  actions,
  source,
  onDone,
}: {
  actions: ActionClient;
  source: Source | null;
  onDone(saved: boolean): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());
  return (
    <form
      className="record-edit-form"
      onChange={() => setRetryKey(crypto.randomUUID())}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const data = new FormData(e.currentTarget);
        const fields = {
          name: String(data.get("name") ?? ""),
          autoTicket: data.get("autoTicket") === "on",
          ticketSeverity: String(data.get("ticketSeverity") ?? "critical"),
        };
        setBusy(true);
        setError("");
        try {
          OpsResult.parse(
            source
              ? await actions.execute(
                  "ops.source.update",
                  {
                    ...fields,
                    id: source.id,
                    expectedVersion: source.version,
                    enabled: data.get("enabled") === "on",
                  },
                  retryKey,
                )
              : await actions.execute(
                  "ops.source.create",
                  { ...fields, key: String(data.get("key") ?? "") },
                  retryKey,
                ),
          );
          onDone(true);
        } catch (cause) {
          setError(errorText(cause));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>{source ? `Edit ${source.name}` : "Add an alert source"}</h2>
      <fieldset className="record-fields" disabled={busy}>
        <label>
          Name
          <input
            name="name"
            required
            maxLength={100}
            defaultValue={source?.name ?? ""}
            placeholder="Production monitoring"
          />
        </label>
        {!source && (
          <label>
            Source key
            <input
              name="key"
              required
              pattern="[a-z][a-z0-9-]{1,39}"
              placeholder="production"
            />
          </label>
        )}
        {source && (
          <label>
            <input
              type="checkbox"
              name="enabled"
              defaultChecked={source.enabled}
            />{" "}
            Accept deliveries
          </label>
        )}
        <label>
          <input
            type="checkbox"
            name="autoTicket"
            defaultChecked={source?.autoTicket ?? false}
          />{" "}
          Open a Support ticket automatically for firing alerts
        </label>
        <label>
          Minimum severity for automatic tickets
          <select
            name="ticketSeverity"
            defaultValue={source?.ticketSeverity ?? "critical"}
          >
            {severities.map((s) => (
              <option key={s} value={s}>
                {severityLabels[s]}
              </option>
            ))}
          </select>
        </label>
      </fieldset>
      <p>
        Automatic tickets use a generic subject and an alert reference, never
        the alert text. Resolution does not close tickets. Requires Support.
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="record-form-actions">
        <button className="primary" disabled={busy}>
          {source ? "Save source" : "Add source"}
        </button>
        <button className="quiet" type="button" disabled={busy} onClick={() => onDone(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export const webModule = {
  manifest,
  title: "Ops",
  icon: Siren,
  description: "Signed alerts linked to Support tickets.",
  component: OpsPage,
  records: [{ type: "alert", title: "Alert", component: AlertRecordView }],
  home: { title: "Firing alerts", component: OpsHome },
} satisfies WebModule;
