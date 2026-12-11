import "./ops.css";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { FunnelSimple } from "@phosphor-icons/react/FunnelSimple";
import { ListBullets } from "@phosphor-icons/react/ListBullets";
import { Plugs } from "@phosphor-icons/react/Plugs";
import { Plus } from "@phosphor-icons/react/Plus";
import { Siren } from "@phosphor-icons/react/Siren";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  AlertPage,
  AlertSeverity,
  AlertSource,
  AlertSummary,
  OpsResult,
} from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";
import { AlertRecordView } from "./alert-record.tsx";
import { AlertTable, type Alert } from "./alert-table.tsx";
import { OpsHome } from "./home.tsx";
import { severities, severityLabels } from "./web-shared.ts";
import { Owen } from "@owneverything/ui";

type Source = z.infer<typeof AlertSource>;
const PAGE = 50;

/** Link state: the open view and the alert filters. Malformed values fall back. */
const OpsView = z.object({
  view: z.enum(["firing", "resolved", "all", "sources"]).catch("firing"),
  severity: AlertSeverity.optional().catch(undefined),
  source: z.uuid().optional().catch(undefined),
});
type View = z.infer<typeof OpsView>["view"];

const views: Record<
  View,
  { label: string; title: string; icon: typeof Siren; empty: [string, string] }
> = {
  firing: {
    label: "Firing",
    title: "Firing alerts",
    icon: Siren,
    empty: [
      "No recorded alerts are firing",
      "Ops lists what your alert sources send. It does not watch your systems itself.",
    ],
  },
  resolved: {
    label: "Resolved",
    title: "Resolved alerts",
    icon: CheckCircle,
    empty: [
      "No resolved alerts",
      "An alert moves here when its source reports it resolved.",
    ],
  },
  all: {
    label: "All",
    title: "All alerts",
    icon: ListBullets,
    empty: [
      "No alerts recorded yet",
      "Alerts appear here when an alert source delivers them.",
    ],
  },
  sources: {
    label: "Alert sources",
    title: "Alert sources",
    icon: Plugs,
    empty: [
      "No alert sources yet",
      "Add one source for each tool that sends alerts. An operator sets its secret in server configuration.",
    ],
  },
};

function OpsPage(props: ModulePageProps) {
  if (props.actions) return <LiveOps {...props} actions={props.actions} />;
  return (
    <section className="module-page" aria-labelledby="ops-title">
      <div className="page-heading">
        <div>
          <h1 id="ops-title">Ops alerts</h1>
          <p>
            Alerts recorded from signed webhooks, with links to Support
            tickets. No dashboards, charts or stored telemetry.
          </p>
        </div>
      </div>
      <div className="empty-state">
        <Siren size={20} aria-hidden="true" />
        <h2>This preview contains no alert data</h2>
        <p>Sign in to review recorded alerts.</p>
      </div>
    </section>
  );
}

function LiveOps({
  actions,
  records,
  viewState,
  navigation,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [localView, setLocalView] = useState<Record<string, unknown>>({});
  const [sources, setSources] = useState<Source[] | null>(null);
  const [sourceError, setSourceError] = useState("");
  const [sourcesBusy, setSourcesBusy] = useState(false);
  const [firing, setFiring] = useState(0);
  const [page, setPage] = useState<{
    key: string;
    rows: Alert[];
    cursor: string | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A failed "Load more" is retried from where it stopped, keeping the rows.
  const [moreFailed, setMoreFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [form, setForm] = useState<{ source: Source | null; opened: number }>({
    source: null,
    opened: 0,
  });
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const epoch = useRef(0);
  const canConfigure = actions.permissions.includes("ops:configure");

  const link = OpsView.parse(viewState?.value ?? localView);
  const view = link.view;
  const severity = link.severity ?? "";
  // A link that names no known source stops filtering once sources load.
  const sourceId =
    link.source && (!sources || sources.some((s) => s.id === link.source))
      ? link.source
      : "";
  const filtered = Boolean(severity || sourceId);
  function show(next: { view?: View; severity?: string; source?: string }) {
    const value = { view, severity, source: sourceId, ...next };
    const state = {
      ...(value.view === "firing" ? {} : { view: value.view }),
      ...(value.severity ? { severity: value.severity } : {}),
      ...(value.source ? { source: value.source } : {}),
    };
    setLocalView(state);
    viewState?.replace(state);
  }

  const key = `${view}:${severity}:${sourceId}`;
  // Rows belong to the view and filters they were loaded for.
  const shown = view !== "sources" && page?.key === key ? page : null;
  const rows = shown?.rows ?? [];
  const query = (cursor?: string) => ({
    limit: PAGE,
    ...(severity ? { severity } : {}),
    ...(view === "firing" || view === "resolved" ? { status: view } : {}),
    ...(sourceId ? { sourceId } : {}),
    ...(cursor ? { cursor } : {}),
  });
  useEffect(() => {
    let cancelled = false;
    setSourceError("");
    setSourcesBusy(true);
    void actions
      .execute("ops.source.list", {})
      .then((value) => {
        if (!cancelled) setSources(z.array(AlertSource).parse(value));
      })
      .catch((cause) => {
        if (!cancelled) setSourceError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setSourcesBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, revision]);
  useEffect(() => {
    let cancelled = false;
    // The sidebar count is a convenience; without it the views still work.
    void actions
      .execute("ops.alert.summary", {})
      .then((value) => {
        if (!cancelled) setFiring(AlertSummary.parse(value).firing);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [actions, revision, records?.revision]);
  useEffect(() => {
    setMoreFailed(false);
    if (view === "sources") return;
    const current = ++epoch.current;
    setError("");
    setBusy(true);
    void actions
      .execute("ops.alert.list", query())
      .then((value) => {
        if (current !== epoch.current) return;
        const next = AlertPage.parse(value);
        setPage({ key, rows: next.rows, cursor: next.nextCursor });
      })
      .catch((cause) => {
        if (current === epoch.current) setError(errorText(cause));
      })
      .finally(() => {
        if (current === epoch.current) setBusy(false);
      });
    return () => {
      epoch.current++;
      setBusy(false);
    };
  }, [actions, key, revision, records?.revision]);
  async function more() {
    if (!shown?.cursor || busy) return;
    const current = epoch.current;
    setError("");
    setMoreFailed(false);
    setBusy(true);
    try {
      const next = AlertPage.parse(
        await actions.execute("ops.alert.list", query(shown.cursor)),
      );
      if (current !== epoch.current) return;
      setPage(
        (previous) =>
          previous && {
            key: previous.key,
            rows: [
              ...previous.rows,
              ...next.rows.filter(
                (row) => !previous.rows.some((old) => old.id === row.id),
              ),
            ],
            cursor: next.nextCursor,
          },
      );
    } catch (cause) {
      if (current === epoch.current) {
        setError(errorText(cause));
        setMoreFailed(true);
      }
    } finally {
      if (current === epoch.current) setBusy(false);
    }
  }
  const refresh = () => setRevision((value) => value + 1);
  function edit(source: Source | null) {
    // A new key per opening gives every visit a fresh form and retry key.
    setForm((previous) => ({ source, opened: previous.opened + 1 }));
    dialog.current?.showModal();
  }
  const sourceName = (id: string) =>
    sources ? (sources.find((s) => s.id === id)?.name ?? "Unknown source") : "";

  /** After a button that removes itself, focus moves to the view title. */
  const focusTitle = () => heading.current?.focus();
  const { title, empty } = views[view];
  const problem = view === "sources" ? sourceError : error || sourceError;
  const loading = view === "sources" ? sourcesBusy : busy;
  const item = (entry: View) => {
    const { label, icon: Icon } = views[entry];
    return (
      <button
        key={entry}
        type="button"
        className="side-nav-item"
        aria-current={view === entry ? "page" : undefined}
        onClick={() => {
          show({ view: entry });
          navigation?.close();
        }}
      >
        <Icon size={16} aria-hidden="true" />
        <span>{label}</span>
        {entry === "firing" && firing > 0 && (
          <span className="side-nav-count">
            {firing.toLocaleString("en-US")}
          </span>
        )}
      </button>
    );
  };
  const nav = (
    <nav aria-label="Ops views">
      <div className="side-nav-group">
        <p className="side-nav-label">Alerts</p>
        {(["firing", "resolved", "all"] as const).map(item)}
      </div>
      <div className="side-nav-group">
        <p className="side-nav-label">Setup</p>
        {item("sources")}
      </div>
    </nav>
  );
  return (
    <section className="module-page ops-page" aria-labelledby="ops-title">
      {navigation ? navigation.render(nav) : nav}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="ops-title" ref={heading} tabIndex={-1}>
            {title}
          </h1>
          {view === "sources"
            ? sources && <span className="count">{sources.length}</span>
            : shown && (
                <span className="count">
                  {rows.length}
                  {shown.cursor ? "+" : ""}
                </span>
              )}
        </div>
        <div className="toolbar-actions">
          <button
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => loading || refresh()}
          >
            Refresh
          </button>
          {view === "sources" && canConfigure && (
            <button className="primary" onClick={() => edit(null)}>
              <Plus size={14} weight="bold" aria-hidden="true" />
              Add source
            </button>
          )}
        </div>
      </header>
      <p className="view-description">
        {view === "sources"
          ? "Each source is one signed endpoint. Its secret is set in server configuration, not here."
          : "Recorded from signed webhooks. No dashboards, charts or stored telemetry."}
      </p>
      {view !== "sources" && (
        <div className="view-toolbar">
          <div className="view-toolbar-group">
            <select
              aria-label="Severity"
              className={`quiet${severity ? " is-active" : ""}`}
              value={severity}
              onChange={(e) => show({ severity: e.target.value })}
            >
              <option value="">Any severity</option>
              {[...severities].reverse().map((s) => (
                <option key={s} value={s}>
                  {severityLabels[s]}
                </option>
              ))}
            </select>
            <select
              aria-label="Source"
              className={`quiet${sourceId ? " is-active" : ""}`}
              value={sourceId}
              onChange={(e) => show({ source: e.target.value })}
            >
              <option value="">All sources</option>
              {sources?.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
      {problem && (
        <p className="notice danger" role="alert">
          <span>{problem}</span>
          <button
            className="quiet"
            onClick={() => (moreFailed ? void more() : refresh())}
          >
            Retry
          </button>
        </p>
      )}
      {view === "sources" ? (
        <>
          <div className="view-body">
            {sources && (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Source</th>
                    <th className="col-secondary">Key</th>
                    <th>Status</th>
                    <th className="col-secondary">Automatic tickets</th>
                  </tr>
                </thead>
                <tbody>
                  {sources.map((s) => (
                    <tr key={s.id}>
                      <td>
                        {canConfigure ? (
                          <button
                            className="record-link"
                            aria-label={`Edit ${s.name}`}
                            onClick={() => edit(s)}
                          >
                            <span>{s.name}</span>
                          </button>
                        ) : (
                          s.name
                        )}
                      </td>
                      <td className="col-secondary">
                        <code>{s.key}</code>
                      </td>
                      <td>
                        {s.enabled ? (
                          <span className="badge success">Accepting</span>
                        ) : (
                          <span className="badge">Disabled</span>
                        )}
                      </td>
                      {s.autoTicket ? (
                        <td className="col-secondary">
                          {severityLabels[s.ticketSeverity]} and above
                        </td>
                      ) : (
                        <td className="muted col-secondary">Off</td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {!sources && !sourceError && (
              <p role="status" className="module-status">
                <Owen state="spin" className="oe-owen-inline" />
                Loading alert sources…
              </p>
            )}
            {sources?.length === 0 && (
              <div className="empty-state">
                <Plugs size={20} aria-hidden="true" />
                <h2>{empty[0]}</h2>
                <p>
                  {canConfigure
                    ? empty[1]
                    : "A workspace owner can add alert sources."}
                </p>
              </div>
            )}
          </div>
          <div className="view-footer">
            <span role="status">
              {!sources
                ? ""
                : sourcesBusy
                  ? "Loading alert sources…"
                  : `${sources.length} ${sources.length === 1 ? "source" : "sources"}`}
            </span>
          </div>
        </>
      ) : (
        <>
          <div className="view-body" aria-busy={busy}>
            {shown && (
              <AlertTable
                rows={rows}
                records={records}
                status={view === "all"}
                sourceName={sourceName}
              />
            )}
            {!shown && !error && (
              <p role="status" className="module-status">
                <Owen state="spin" className="oe-owen-inline" />
                Loading alerts…
              </p>
            )}
            {shown && !rows.length && (
              <div className="empty-state">
                {filtered ? (
                  <>
                    <FunnelSimple size={20} aria-hidden="true" />
                    <h2>No matching alerts</h2>
                    <p>
                      No {view === "all" ? "alerts" : title.toLowerCase()} match
                      these filters.
                    </p>
                    <button
                      className="quiet"
                      onClick={() => {
                        show({ severity: "", source: "" });
                        focusTitle();
                      }}
                    >
                      Clear filters
                    </button>
                  </>
                ) : sources?.length === 0 ? (
                  <>
                    <Plugs size={20} aria-hidden="true" />
                    <h2>{views.sources.empty[0]}</h2>
                    <p>
                      Alerts appear here once a monitoring tool sends them to
                      an alert source.
                    </p>
                    {canConfigure && (
                      <button
                        className="primary"
                        onClick={() => {
                          show({ view: "sources" });
                          focusTitle();
                        }}
                      >
                        Set up alert sources
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <CheckCircle size={20} aria-hidden="true" />
                    <h2>{empty[0]}</h2>
                    <p>{empty[1]}</p>
                  </>
                )}
              </div>
            )}
          </div>
          <div className="view-footer">
            <span role="status">
              {!shown
                ? ""
                : busy
                  ? "Loading alerts…"
                  : `${rows.length}${shown.cursor ? "+" : ""} ${rows.length === 1 ? "alert" : "alerts"}`}
            </span>
            {shown?.cursor && (
              <button
                className="quiet"
                aria-busy={busy}
                aria-disabled={busy}
                onClick={() => void more()}
              >
                Load more
              </button>
            )}
          </div>
        </>
      )}
      <Dialog
        ref={dialog}
        aria-label={form.source ? "Edit alert source" : "Add alert source"}
        aria-busy={saving}
        onCancel={(e) => {
          if (saving) e.preventDefault();
        }}
      >
        <SourceForm
          key={form.opened}
          actions={actions}
          source={form.source}
          busy={saving}
          setBusy={setSaving}
          onDone={(saved) => {
            dialog.current?.close();
            if (saved) refresh();
          }}
        />
      </Dialog>
    </section>
  );
}

function SourceForm({
  actions,
  source,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  source: Source | null;
  busy: boolean;
  setBusy(busy: boolean): void;
  onDone(saved: boolean): void;
}) {
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());
  const [autoTicket, setAutoTicket] = useState(source?.autoTicket ?? false);
  return (
    <form
      onChange={() => setRetryKey(crypto.randomUUID())}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const data = new FormData(e.currentTarget);
        const fields = {
          name: String(data.get("name") ?? ""),
          autoTicket,
          // A disabled select is not submitted; the stored threshold is kept.
          ticketSeverity: String(
            data.get("ticketSeverity") ?? source?.ticketSeverity ?? "critical",
          ),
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
      <h2>{source ? `Edit ${source.name}` : "Add alert source"}</h2>
      {source && (
        <dl className="record-properties ops-source-key">
          <dt>Source key</dt>
          <dd>
            <code>{source.key}</code>
          </dd>
        </dl>
      )}
      <fieldset className="record-fields" disabled={busy}>
        <label>
          Name
          <input
            name="name"
            required
            maxLength={100}
            defaultValue={source?.name ?? ""}
            placeholder="Production monitoring"
            autoFocus
          />
        </label>
        {!source && (
          <label>
            Source key
            <input
              name="key"
              required
              pattern="[a-z][a-z0-9\-]{1,39}"
              title="2 to 40 lowercase letters, digits or dashes, starting with a letter"
              placeholder="production"
            />
            <small>
              2 to 40 lowercase letters, digits or dashes, starting with a
              letter. It must match the key in server configuration and cannot
              be changed later.
            </small>
          </label>
        )}
        {source && (
          <label className="checkbox-label">
            <input
              type="checkbox"
              name="enabled"
              defaultChecked={source.enabled}
            />
            Accept deliveries
          </label>
        )}
        <label className="checkbox-label">
          <input
            type="checkbox"
            name="autoTicket"
            checked={autoTicket}
            onChange={(e) => setAutoTicket(e.target.checked)}
          />
          Open a Support ticket automatically for firing alerts
        </label>
        <label>
          Minimum severity for automatic tickets
          <select
            name="ticketSeverity"
            disabled={!autoTicket}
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
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <button
          className="quiet"
          type="button"
          aria-disabled={busy}
          onClick={() => busy || onDone(false)}
        >
          Cancel
        </button>
        <button className="primary" aria-disabled={busy}>
          {source ? "Save source" : "Add source"}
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
  layout: "workspace",
  records: [{ type: "alert", title: "Alert", component: AlertRecordView }],
  home: { title: "Firing alerts", component: OpsHome },
} satisfies WebModule;
