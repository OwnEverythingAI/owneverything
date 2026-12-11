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
  AlertSourceCredential,
  AlertSummary,
  OpsResult,
  ProjectRecord,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";
import { AlertRecordView } from "./alert-record.tsx";
import { AlertTable, type Alert } from "./alert-table.tsx";
import { OpsHome } from "./home.tsx";
import { severities, severityLabels } from "./web-shared.ts";

type Source = z.infer<typeof AlertSource>;
const PAGE = 50;
/** The host dispatches this on the window when a record changes elsewhere. */
const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";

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
      "Add one source for each tool that sends alerts. Each gets its own webhook address and signing secret.",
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
            Alerts recorded from signed webhooks, with links to Projects
            tasks and Support tickets. No dashboards, charts or stored
            telemetry.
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
  useEffect(() => {
    // A delivery recorded while the page is open appears without a reload.
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "ops") setRevision((value) => value + 1);
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () =>
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
  }, []);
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
          ? "Each source is one signed endpoint with its own secret, stored encrypted and shown once."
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
                    <th className="col-secondary">Last delivery</th>
                    <th className="col-secondary">Automatic tasks</th>
                    <th className="col-optional">Automatic tickets</th>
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
                      {s.lastDeliveryAt ? (
                        <td className="col-secondary">
                          <time dateTime={s.lastDeliveryAt}>
                            {formatDateTime(s.lastDeliveryAt)}
                          </time>
                        </td>
                      ) : (
                        <td className="muted col-secondary">
                          Waiting for first delivery
                        </td>
                      )}
                      {s.autoTask ? (
                        <td className="col-secondary">
                          {severityLabels[s.taskSeverity]} and above
                        </td>
                      ) : (
                        <td className="muted col-secondary">Off</td>
                      )}
                      {s.autoTicket ? (
                        <td className="col-optional">
                          {severityLabels[s.ticketSeverity]} and above
                        </td>
                      ) : (
                        <td className="muted col-optional">Off</td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {!sources && !sourceError && (
              <p role="status" className="module-status">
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
        className="ops-source-dialog"
        aria-busy={saving}
        onCancel={(e) => {
          if (saving) e.preventDefault();
        }}
      >
        <SourceForm
          key={form.opened}
          actions={actions}
          source={form.source}
          sources={sources ?? []}
          busy={saving}
          setBusy={setSaving}
          onSaved={refresh}
          onDone={(saved) => {
            dialog.current?.close();
            if (saved) refresh();
          }}
        />
      </Dialog>
    </section>
  );
}

/** What the owner needs to connect a sender, right after a secret is issued. */
type Issued = {
  sourceId: string;
  name: string;
  key: string;
  /** Absent when the server could not store a secret, or on a replayed request. */
  secret: string | null;
  /** The source's last delivery when the secret was issued; a change means a new delivery. */
  deliveredBefore: string | null;
};

function SourceForm({
  actions,
  source,
  sources,
  busy,
  setBusy,
  onSaved,
  onDone,
}: {
  actions: ActionClient;
  source: Source | null;
  /** The live source list, read for the delivery state after a secret is issued. */
  sources: readonly Source[];
  busy: boolean;
  setBusy(busy: boolean): void;
  /** A change was saved; the dialog stays open. */
  onSaved(): void;
  onDone(saved: boolean): void;
}) {
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());
  const [autoTicket, setAutoTicket] = useState(source?.autoTicket ?? false);
  const [autoTask, setAutoTask] = useState(source?.autoTask ?? false);
  const [projects, setProjects] = useState<{ id: string; name: string }[] | null>(
    null,
  );
  const [projectsUnavailable, setProjectsUnavailable] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [issued, setIssued] = useState<Issued | null>(null);
  const canReadProjects = actions.permissions.includes("project:read");
  useEffect(() => {
    if (!canReadProjects) {
      setProjectsUnavailable(true);
      return;
    }
    let cancelled = false;
    // Projects is reached through its public action; it may be disabled.
    void actions
      .execute("projects.project.list", { limit: 100 })
      .then((value) => {
        if (!cancelled)
          setProjects(
            z
              .array(ProjectRecord)
              .parse(value)
              .filter(
                (project) =>
                  project.status !== "archived" ||
                  project.id === source?.taskProjectId,
              )
              .map((project) => ({ id: project.id, name: project.name })),
          );
      })
      .catch(() => {
        if (!cancelled) setProjectsUnavailable(true);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, canReadProjects, source?.taskProjectId]);
  if (issued)
    return (
      <SourceCredential
        issued={issued}
        current={sources.find((s) => s.id === issued.sourceId)}
        onDone={() => onDone(true)}
      />
    );
  async function rotate() {
    if (!source || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = AlertSourceCredential.parse(
        await actions.execute(
          "ops.source.rotateSecret",
          { id: source.id, expectedVersion: source.version },
          retryKey,
        ),
      );
      setIssued({
        sourceId: source.id,
        name: source.name,
        key: source.key,
        secret: result.secret ?? null,
        deliveredBefore: source.lastDeliveryAt,
      });
      onSaved();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  // A stored project stays selectable even when it is beyond the listed ones.
  const projectOptions = [
    ...(projects ?? []),
    ...(source?.taskProjectId &&
    !(projects ?? []).some((p) => p.id === source.taskProjectId)
      ? [{ id: source.taskProjectId, name: "Current project" }]
      : []),
  ];
  return (
    <form
      onChange={() => setRetryKey(crypto.randomUUID())}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const data = new FormData(e.currentTarget);
        const taskProjectId =
          String(data.get("taskProjectId") ?? source?.taskProjectId ?? "") || null;
        if (autoTask && !taskProjectId) {
          setError("Choose a project for automatic tasks.");
          return;
        }
        const name = String(data.get("name") ?? "");
        const fields = {
          name,
          autoTask,
          // A disabled select is not submitted; the stored value is kept.
          taskSeverity: String(
            data.get("taskSeverity") ?? source?.taskSeverity ?? "critical",
          ),
          taskProjectId,
          autoTicket,
          ticketSeverity: String(
            data.get("ticketSeverity") ?? source?.ticketSeverity ?? "critical",
          ),
        };
        setBusy(true);
        setError("");
        try {
          if (source) {
            OpsResult.parse(
              await actions.execute(
                "ops.source.update",
                {
                  ...fields,
                  id: source.id,
                  expectedVersion: source.version,
                  enabled: data.get("enabled") === "on",
                },
                retryKey,
              ),
            );
            onDone(true);
            return;
          }
          const key = String(data.get("key") ?? "");
          const created = AlertSourceCredential.parse(
            await actions.execute("ops.source.create", { ...fields, key }, retryKey),
          );
          setIssued({
            sourceId: created.id,
            name,
            key,
            secret: created.secret ?? null,
            deliveredBefore: null,
          });
          onSaved();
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
          <dt>Webhook URL</dt>
          <dd>
            <code>{webhookUrl(source.key)}</code>
          </dd>
          <dt>Signing secret</dt>
          <dd>
            {source.hasSecret
              ? "Stored encrypted. It cannot be shown again."
              : "None stored here. Deliveries verify against the server's configuration, if it names this key."}
          </dd>
          <dt>Last delivery</dt>
          <dd>
            {source.lastDeliveryAt ? (
              <time dateTime={source.lastDeliveryAt}>
                {formatDateTime(source.lastDeliveryAt)}
              </time>
            ) : (
              "Waiting for first delivery"
            )}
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
              letter. It becomes the last part of the webhook URL and cannot be
              changed later.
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
        <label>
          Project for tasks
          <select
            name="taskProjectId"
            disabled={projectsUnavailable}
            defaultValue={source?.taskProjectId ?? ""}
            // Options arrive after the first render; the stored choice is applied then.
            key={projectOptions.length}
          >
            <option value="">No project</option>
            {projectOptions.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
          <small>
            {projectsUnavailable
              ? "Projects is not available to you in this workspace, so the project cannot be changed here."
              : "Tasks created from this source's alerts go to this project."}
          </small>
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            name="autoTask"
            checked={autoTask}
            onChange={(e) => setAutoTask(e.target.checked)}
          />
          Create a Projects task automatically for firing alerts
        </label>
        <label>
          Minimum severity for automatic tasks
          <select
            name="taskSeverity"
            disabled={!autoTask}
            defaultValue={source?.taskSeverity ?? "critical"}
          >
            {severities.map((s) => (
              <option key={s} value={s}>
                {severityLabels[s]}
              </option>
            ))}
          </select>
        </label>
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
        An automatic task takes the alert title and waits in the project's
        triage queue. An automatic ticket uses a generic subject and an alert
        reference, never the alert text, and requires Support. Resolution
        closes neither.
      </p>
      {source && (
        <div className="ops-rotate">
          {confirmRotate ? (
            <>
              <p className="notice" role="status">
                {source.hasSecret
                  ? "Rotating replaces the secret now. Deliveries signed with the current secret are refused until the sender has the new one."
                  : "Generating a secret stores it here. From then on this source verifies against it alone, not against the server's configuration."}
              </p>
              <button
                type="button"
                className="quiet"
                aria-disabled={busy}
                onClick={() => void rotate()}
              >
                {source.hasSecret ? "Rotate now" : "Generate now"}
              </button>
              <button
                type="button"
                className="quiet"
                aria-disabled={busy}
                onClick={() => busy || setConfirmRotate(false)}
              >
                Keep current
              </button>
            </>
          ) : (
            <button
              type="button"
              className="quiet"
              aria-disabled={busy}
              onClick={() => busy || setConfirmRotate(true)}
            >
              {source.hasSecret ? "Rotate secret…" : "Generate secret…"}
            </button>
          )}
        </div>
      )}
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

const webhookUrl = (key: string) =>
  `${typeof window === "undefined" ? "" : window.location.origin}/api/ops/alerts/${key}`;

/** A signed delivery a person can paste into a shell to test the source. */
const signedExample = (url: string) =>
  `SECRET='<signing secret>'
body='{"version":1,"name":"TestAlert","fingerprint":"test:first-delivery","severity":"info","status":"firing","title":"Test alert","timestamp":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'"}'
ts=$(date +%s)
sig=$(printf 'v1:%s:%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -sS ${url} \\
  -H 'content-type: application/json' \\
  -H "x-owneverything-timestamp: $ts" \\
  -H "x-owneverything-signature: v1=$sig" \\
  --data-binary "$body"`;

/** A read-only value with a copy control; the value stays selectable when copying is blocked. */
function CopyField({
  label,
  copyLabel,
  value,
}: {
  label: string;
  copyLabel: string;
  value: string;
}) {
  const [copied, setCopied] = useState<"" | "copied" | "blocked">("");
  const field = useRef<HTMLInputElement>(null);
  return (
    <>
      <div className="ops-copy-field">
        <label>
          {label}
          <input
            ref={field}
            readOnly
            value={value}
            spellCheck={false}
            onFocus={(e) => e.target.select()}
          />
        </label>
        <button
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              setCopied("copied");
            } catch {
              // No clipboard access, as on a page served without HTTPS: leave the value selected.
              field.current?.select();
              setCopied("blocked");
            }
          }}
        >
          {copied === "copied" ? "Copied" : copyLabel}
        </button>
      </div>
      {copied === "blocked" && (
        <p className="record-caption" role="status">
          Your browser blocked copying. The value is selected: copy it from the
          field.
        </p>
      )}
    </>
  );
}

/** The webhook address and the secret, shown once after a source is added or its secret rotated. */
function SourceCredential({
  issued,
  current,
  onDone,
}: {
  issued: Issued;
  current: Source | undefined;
  onDone(): void;
}) {
  const url = webhookUrl(issued.key);
  const delivered =
    current?.lastDeliveryAt && current.lastDeliveryAt !== issued.deliveredBefore
      ? current.lastDeliveryAt
      : null;
  return (
    <div className="ops-credential">
      <h2>Connect {issued.name}</h2>
      <p>
        Point your monitoring tool at this address and sign each request with
        the secret.
      </p>
      <div className="record-fields">
        <CopyField label="Webhook URL" copyLabel="Copy URL" value={url} />
        {issued.secret ? (
          <>
            <CopyField
              label="Signing secret"
              copyLabel="Copy secret"
              value={issued.secret}
            />
            <p className="notice" role="status">
              This is the only time the secret is shown. Store it in your
              monitoring tool now. If it is lost, rotate the secret.
            </p>
          </>
        ) : (
          <p className="notice" role="status">
            No secret is shown. Either this request was already answered once,
            or this server has no encryption key and stored none. Rotate the
            secret from the source to get a new one.
          </p>
        )}
      </div>
      <details className="ops-example">
        <summary>Signed request example</summary>
        <pre>{signedExample(url)}</pre>
        <p className="record-caption">
          Sign the exact bytes you send. The Ops guide lists every field.
        </p>
      </details>
      <p className="ops-delivery-state" role="status">
        {delivered ? (
          <>
            <CheckCircle size={16} weight="fill" aria-hidden="true" /> First
            delivery received{" "}
            <time dateTime={delivered}>{formatDateTime(delivered)}</time>.
          </>
        ) : (
          "Waiting for first delivery. This updates when an alert is recorded."
        )}
      </p>
      <div className="dialog-actions">
        <button className="primary" type="button" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}

export const webModule = {
  manifest,
  title: "Ops",
  icon: Siren,
  description: "Signed alerts linked to Projects tasks and Support tickets.",
  component: OpsPage,
  layout: "workspace",
  records: [{ type: "alert", title: "Alert", component: AlertRecordView }],
  home: { title: "Firing alerts", component: OpsHome },
} satisfies WebModule;
