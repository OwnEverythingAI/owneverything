import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import { ClockCounterClockwise } from "@phosphor-icons/react/ClockCounterClockwise";
import { Plug } from "@phosphor-icons/react/Plug";
import { PlugsConnected } from "@phosphor-icons/react/PlugsConnected";
import { Plus } from "@phosphor-icons/react/Plus";
import { Terminal } from "@phosphor-icons/react/Terminal";
import { Warning } from "@phosphor-icons/react/Warning";
import {
  ExternalAppCatalogState,
  ExternalAppView,
  RemotePluginOverview,
  RemotePluginRecord,
  RemoteRunDetail,
  RemoteRunRecord,
  RemoteRunStatus,
  resolveExternalAppBaseUrl,
} from "@owneverything/contracts";
import {
  BADGE_REFRESH_EVENT,
  errorText,
  formatDateTime,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";
import "./web.css";

type Plugin = z.infer<typeof RemotePluginRecord>;
type Run = z.infer<typeof RemoteRunRecord>;
type Detail = z.infer<typeof RemoteRunDetail>;
type Overview = z.infer<typeof RemotePluginOverview>;
type View = "apps" | "runners" | "runs";
/** What the side panel shows. Records are looked up by ID, so the panel follows a refresh. */
type Panel =
  | { kind: "register"; replace?: Plugin }
  | { kind: "app" | "runner" | "run"; id: string };

const RUN_LIMIT = 50;
const VIEWS = {
  apps: {
    title: "External apps",
    icon: PlugsConnected,
    description:
      "Services installed from an app.json manifest, connected by signed webhooks and a scoped credential.",
  },
  runners: {
    title: "Command runners",
    icon: Terminal,
    description:
      "The older way to run reviewed code: commands run only when an owner queues them.",
  },
  runs: {
    title: "Runs",
    icon: ClockCounterClockwise,
    description: "Every run of a command runner, newest first.",
  },
} as const;
const PANEL_LABELS = {
  register: "Register a manifest",
  app: "External app details",
  runner: "Command runner details",
  run: "Run details",
} as const;

// A state word and the badge that carries it.
const STATE = {
  enabled: ["Enabled", "badge success"],
  disabled: ["Disabled", "badge"],
} as const;
const HEALTH = {
  healthy: ["Healthy", "badge success"],
  unhealthy: ["Unhealthy", "badge danger"],
  unknown: ["Not checked", "badge"],
} as const;
const RUN_STATUS = {
  queued: ["Queued", "badge"],
  leased: ["Starting", "badge accent"],
  running: ["Running", "badge accent"],
  completed: ["Completed", "badge success"],
  failed: ["Failed", "badge danger"],
  cancelled: ["Cancelled", "badge"],
  uncertain: ["Uncertain", "badge warn"],
} as const;

const json = (value: unknown) => JSON.stringify(value, null, 2);
const number = (value: number) => value.toLocaleString("en-US");
/** A count for the sidebar and the header: nothing for zero, "50+" for a list that was cut off. */
const countText = (count = 0, limit = Infinity) =>
  count ? `${count}${count >= limit ? "+" : ""}` : "";
const baseUrlOf = (app: ExternalAppView) =>
  app.baseUrl ?? resolveExternalAppBaseUrl(app.manifest) ?? "Not configured";

function Badge({ of: [label, className] }: { of: readonly [string, string] }) {
  return <span className={className}>{label}</span>;
}
function Moment({ at }: { at: string }) {
  return <time dateTime={at}>{formatDateTime(at)}</time>;
}
/** An action or event name, set like the code it is. In a narrow column it breaks after a dot. */
function Name({ of }: { of: string }) {
  return (
    <code>
      {of.split(".").map((part, index) => (
        <Fragment key={index}>
          {index > 0 && (
            <>
              .<wbr />
            </>
          )}
          {part}
        </Fragment>
      ))}
    </code>
  );
}
function Names({ of }: { of: readonly string[] }) {
  return of.map((name, index) => (
    <Fragment key={name}>
      {index > 0 && ", "}
      <Name of={name} />
    </Fragment>
  ));
}
/**
 * A failed action reports in the panel's action bar. It follows the buttons, so a
 * destructive one stays first and keeps its place; the bar draws it above them.
 */
function ActionError({ of }: { of: string }) {
  return (
    of && (
      <p className="notice danger" role="alert">
        {of}
      </p>
    )
  );
}
/**
 * A record in the panel: its title with its state as the panel's header, then
 * everything else in one root, so its parts share one readable column when the
 * panel is expanded.
 */
function PanelRecord({
  title,
  state,
  children,
}: {
  title: string;
  state: readonly [string, string];
  children: ReactNode;
}) {
  return (
    <>
      <header>
        <h2>{title}</h2>
        <Badge of={state} />
      </header>
      <div>{children}</div>
    </>
  );
}
function Section({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: ReactNode;
}) {
  return (
    <section className="module-section">
      <div className="module-section-heading">
        <div>
          <h3>{title}</h3>
          {note && <p>{note}</p>}
        </div>
      </div>
      {children}
    </section>
  );
}

/** One retry key per distinct request, reused after a lost response. */
function useMutation(actions: ActionClient | undefined, changed: () => void) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const retry = useRef<{ fingerprint: string; key: string } | null>(null);
  // A panel closed while its request is in flight must not reopen when the response lands.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return {
    busy,
    error,
    setError,
    async run(name: string, input: unknown, done?: (value: unknown) => void) {
      if (!actions || busy) return;
      const fingerprint = JSON.stringify([name, input]);
      if (retry.current?.fingerprint !== fingerprint)
        retry.current = { fingerprint, key: crypto.randomUUID() };
      setBusy(true);
      setError("");
      try {
        const value = await actions.execute(name, input, retry.current.key);
        retry.current = null;
        if (mounted.current) done?.(value);
        changed();
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy(false);
      }
    },
  };
}

function RemotePluginsPage({
  actions,
  confirm,
  Dialog = "dialog",
  navigation,
  viewState,
}: ModulePageProps) {
  const [overview, setOverview] = useState<Overview | null>(null),
    [externalApps, setExternalApps] = useState<ExternalAppView[] | null>(null),
    [runs, setRuns] = useState<Run[]>([]),
    [matching, setMatching] = useState<{
      status: RemoteRunStatus;
      runs: Run[];
    } | null>(null),
    [panel, setPanel] = useState<Panel | null>(null),
    [revision, setRevision] = useState(0),
    [settled, setSettled] = useState(-1),
    [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null),
    heading = useRef<HTMLHeadingElement>(null);
  // The Runs view can show one status only, so an old run that still needs review stays reachable.
  const status = RemoteRunStatus.safeParse(viewState?.value["status"]).data;
  const changed = () => setRevision((r) => r + 1);
  const externalChanged = () => {
    changed();
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
    }
  };
  const canRead = !!actions?.permissions.includes("remote-plugins:read");
  const canManage = !!actions?.permissions.includes("remote-plugins:manage");
  const canManageApps = !!actions?.permissions.includes("app:manage");
  useEffect(() => {
    if (!actions || !canRead) return;
    let active = true;
    Promise.all([
      actions.execute("remote-plugins.overview.get", {}),
      actions.execute("remote-plugins.run.list", { limit: RUN_LIMIT }),
      status
        ? actions.execute("remote-plugins.run.list", {
            limit: RUN_LIMIT,
            status,
          })
        : null,
      // Only owners may list external apps. A list that fails is reported in its own view.
      canManageApps
        ? actions
            .execute("workspace.externalApp.list", {})
            .then((res) => ExternalAppCatalogState.parse(res).apps)
            .catch(() => null)
        : null,
    ])
      .then(([o, r, filtered, apps]) => {
        if (!active) return;
        setOverview(RemotePluginOverview.parse(o));
        setRuns(z.array(RemoteRunRecord).parse(r));
        setMatching(
          status
            ? { status, runs: z.array(RemoteRunRecord).parse(filtered) }
            : null,
        );
        setExternalApps(apps);
        setError("");
      })
      .catch((e) => active && setError(errorText(e)))
      .finally(() => active && setSettled(revision));
    return () => {
      active = false;
    };
  }, [actions, canRead, canManageApps, revision, status]);

  if (!actions)
    return (
      <section className="module-page" aria-labelledby="remote-plugins-title">
        <div className="page-heading">
          <div>
            <h1 id="remote-plugins-title">Remote Plugins</h1>
            <p>
              Reviewed code that runs outside the workspace and reaches it only
              through the actions it declares.
            </p>
          </div>
        </div>
        <p className="notice">
          <span>
            Remote plugins need a configured workspace with a database. Nothing
            can be installed, registered or run in this demo.
          </span>
        </p>
      </section>
    );
  if (!canRead)
    return (
      <section className="module-page" aria-labelledby="remote-plugins-title">
        <div className="view-body">
          <div className="empty-state page-message">
            <Plug size={20} aria-hidden="true" />
            <h1 id="remote-plugins-title">
              You do not have access to remote plugins
            </h1>
            <p>
              Workspace owners install, review and run code that executes
              outside the workspace.
            </p>
          </div>
        </div>
      </section>
    );

  const requested = viewState?.value["view"];
  const view: View =
    requested === "runners" || requested === "runs"
      ? requested
      : canManageApps
        ? "apps"
        : "runners";
  const show = (next: View) => {
    viewState?.replace({ view: next });
    navigation?.close();
  };
  // When the panel's content is swapped, the control that had focus is gone: keep focus inside.
  const keepFocus = () => dialog.current?.focus();
  const open = (next: Panel) => {
    setPanel(next);
    if (dialog.current?.open) keepFocus();
    else dialog.current?.showModal();
  };
  const close = () => dialog.current?.close();
  // A saved record is shown at once; the list refresh follows.
  const savedRunner = (plugin: Plugin) => {
    setOverview(
      (o) =>
        o && {
          ...o,
          plugins: o.plugins.some((p) => p.id === plugin.id)
            ? o.plugins.map((p) => (p.id === plugin.id ? plugin : p))
            : [...o.plugins, plugin],
        },
    );
    keepFocus();
  };
  const savedApp = (saved: ExternalAppView) => {
    setExternalApps(
      (apps) => apps && apps.map((a) => (a.id === saved.id ? saved : a)),
    );
    keepFocus();
  };
  // The row that opened the panel is gone after a removal, so focus moves to the view's title.
  const removed = () => {
    close();
    heading.current?.focus();
  };
  const openId = panel && panel.kind !== "register" ? panel.id : undefined;
  const replacing = panel?.kind === "register" ? panel.replace : undefined;
  const recordKind = panel?.kind === "app" ? "external app" : "command runner";
  const app =
    panel?.kind === "app" && externalApps?.find((a) => a.id === panel.id);
  const runner =
    panel?.kind === "runner" &&
    overview?.plugins.find((p) => p.id === panel.id);
  // Null while the runs with the chosen status are still loading.
  const shownRuns = !status
    ? runs
    : matching?.status === status
      ? matching.runs
      : null;

  // The sidebar counts everything; the Runs title counts what its filter shows.
  const counts: Record<View, string> = {
    apps: countText(externalApps?.length),
    runners: countText(overview?.plugins.length),
    runs: countText(runs.length, RUN_LIMIT),
  };
  const count =
    view === "runs" ? countText(shownRuns?.length, RUN_LIMIT) : counts[view];
  const navItem = (key: View) => {
    const { title, icon: Icon } = VIEWS[key];
    return (
      <button
        type="button"
        className="side-nav-item"
        aria-current={view === key ? "page" : undefined}
        onClick={() => show(key)}
      >
        <Icon size={16} aria-hidden="true" />
        <span>{title}</span>
        {counts[key] && <span className="side-nav-count">{counts[key]}</span>}
      </button>
    );
  };
  const problem =
    error ||
    (view === "apps" && overview && !externalApps
      ? "External apps could not be loaded. Refresh to try again."
      : "");
  // A safe runtime is a quiet footnote; a missing or unsafe one is a warning above the list.
  const runtime = view === "apps" ? undefined : overview?.runtime;
  const sandbox = runtime?.adapter && runtime.isolated ? runtime.adapter : "";
  const cutOff = view === "runs" && (shownRuns?.length ?? 0) >= RUN_LIMIT;
  const statusLabel = status ? RUN_STATUS[status][0].toLowerCase() : "";
  const loading = settled !== revision;

  return (
    <section
      className="module-page remote-plugins-page"
      aria-labelledby="remote-plugins-title"
    >
      {navigation?.render(
        <nav aria-label="Remote plugin views">
          <div className="side-nav-group">
            <p className="side-nav-label">Extensions</p>
            {canManageApps && navItem("apps")}
            {navItem("runners")}
          </div>
          <div className="side-nav-group">
            <p className="side-nav-label">Activity</p>
            {navItem("runs")}
          </div>
        </nav>,
      )}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="remote-plugins-title" ref={heading} tabIndex={-1}>
            {VIEWS[view].title}
          </h1>
          {count && <span className="count">{count}</span>}
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => {
              if (!loading) changed();
            }}
          >
            Refresh
          </button>
          {view === "apps" && (
            <a className="button-link" href="/catalog">
              Open App Catalog
            </a>
          )}
          {view === "runners" && canManage && (
            <button
              type="button"
              className="primary"
              onClick={() => open({ kind: "register" })}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              Register a manifest
            </button>
          )}
        </div>
      </header>
      <p className="view-description">{VIEWS[view].description}</p>
      {problem && (
        <p className="notice danger" role="alert">
          {problem}
        </p>
      )}
      {runtime && !sandbox && (
        <p className="notice warn" role="status">
          <Warning size={16} aria-hidden="true" />
          {runtime.adapter ? (
            <span>
              The <strong>{runtime.adapter}</strong> runtime is not isolated.
              Plugins run as the worker's operating system user. Use it for
              development only.
            </span>
          ) : (
            <span>
              No runtime adapter is configured. Runs stay queued until an
              operator configures one and starts the remote plugin worker.
            </span>
          )}
        </p>
      )}
      {view === "runs" && (runs.length > 0 || status) && (
        <div className="view-toolbar">
          <div className="view-toolbar-group">
            <select
              className={status ? "quiet is-active" : "quiet"}
              aria-label="Filter runs by status"
              value={status ?? ""}
              onChange={(e) =>
                viewState?.replace(
                  e.target.value
                    ? { view: "runs", status: e.target.value }
                    : { view: "runs" },
                )
              }
            >
              <option value="">All statuses</option>
              {RemoteRunStatus.options.map((key) => (
                <option key={key} value={key}>
                  {RUN_STATUS[key][0]}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
      {!overview || (view === "runs" && !shownRuns) ? (
        <div className="view-body padded">
          {!error && (
            <p className="module-status" role="status">
              Loading {VIEWS[view].title.toLowerCase()}…
            </p>
          )}
        </div>
      ) : (
        <div className="view-body">
          {view === "apps" &&
            externalApps &&
            (externalApps.length ? (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>State</th>
                    <th className="col-secondary">Health</th>
                    <th className="col-optional">Version</th>
                    <th className="col-optional">Base URL</th>
                    <th className="col-secondary">Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {externalApps.map((a) => (
                    <tr
                      key={a.id}
                      className={a.id === openId ? "selected" : undefined}
                    >
                      <td>
                        <button
                          type="button"
                          className="record-link"
                          onClick={() => open({ kind: "app", id: a.id })}
                        >
                          <span>{a.name}</span>
                        </button>
                      </td>
                      <td>
                        <Badge of={STATE[a.state]} />
                      </td>
                      <td className="col-secondary">
                        <Badge of={HEALTH[a.healthStatus]} />
                      </td>
                      <td className="muted col-optional">{a.version}</td>
                      <td className="muted col-optional">{baseUrlOf(a)}</td>
                      <td className="col-secondary">
                        <Moment at={a.updatedAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="empty-state">
                <PlugsConnected size={20} aria-hidden="true" />
                <h2>No external apps installed</h2>
                <p>
                  Install one from the App Catalog with its app.json manifest.
                  It appears here with its state and health.
                </p>
              </div>
            ))}
          {view === "runners" &&
            (overview.plugins.length ? (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>State</th>
                    <th className="col-optional">Version</th>
                    <th className="col-optional">Commands</th>
                    <th className="numeric col-optional">Allowed actions</th>
                    <th className="col-secondary">Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.plugins.map((p) => (
                    <tr
                      key={p.id}
                      className={p.id === openId ? "selected" : undefined}
                    >
                      <td>
                        <button
                          type="button"
                          className="record-link"
                          onClick={() => open({ kind: "runner", id: p.id })}
                        >
                          <span>{p.manifest.name}</span>
                        </button>
                      </td>
                      <td>
                        <Badge of={STATE[p.state]} />
                      </td>
                      <td className="muted col-optional">
                        {p.manifest.version}
                      </td>
                      <td className="muted col-optional">
                        {p.manifest.commands.map((c) => c.name).join(", ")}
                      </td>
                      <td className="numeric col-optional">
                        {p.capabilities.length}
                      </td>
                      <td className="col-secondary">
                        <Moment at={p.updatedAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="empty-state">
                <Terminal size={20} aria-hidden="true" />
                <h2>No command runners registered</h2>
                <p>
                  {canManage
                    ? "Register a manifest to review what it may call. It stays disabled until you enable it."
                    : "A workspace owner can register a manifest. Registered runners appear here."}
                </p>
              </div>
            ))}
          {view === "runs" &&
            shownRuns &&
            (shownRuns.length ? (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Run</th>
                    <th>Status</th>
                    <th className="col-optional">Runner version</th>
                    <th className="numeric col-optional">Attempts</th>
                    <th className="col-secondary">Created</th>
                  </tr>
                </thead>
                <tbody>
                  {shownRuns.map((r) => (
                    <tr
                      key={r.id}
                      className={r.id === openId ? "selected" : undefined}
                    >
                      <td>
                        <button
                          type="button"
                          className="record-link"
                          onClick={() => open({ kind: "run", id: r.id })}
                        >
                          <span>
                            {r.pluginName} · {r.command}
                          </span>
                          <span className="sr-only">
                            , {formatDateTime(r.createdAt)}
                          </span>
                        </button>
                      </td>
                      <td>
                        <Badge of={RUN_STATUS[r.status]} />
                      </td>
                      <td className="muted col-optional">
                        {r.manifestVersion}
                      </td>
                      <td className="numeric col-optional">{r.attempts}</td>
                      <td className="col-secondary">
                        <Moment at={r.createdAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : status ? (
              <div className="empty-state">
                <ClockCounterClockwise size={20} aria-hidden="true" />
                <h2>No {statusLabel} runs</h2>
                <p>No run has this status right now.</p>
                <button
                  type="button"
                  onClick={() => viewState?.replace({ view: "runs" })}
                >
                  Show all runs
                </button>
              </div>
            ) : (
              <div className="empty-state">
                <ClockCounterClockwise size={20} aria-hidden="true" />
                <h2>No runs yet</h2>
                <p>
                  Queue a command from an enabled command runner. Each run
                  appears here with its status and the changes it made.
                </p>
                <button type="button" onClick={() => show("runners")}>
                  Go to command runners
                </button>
              </div>
            ))}
        </div>
      )}
      {(cutOff || sandbox) && (
        <div className="view-footer">
          {cutOff && (
            <span>
              Showing the {RUN_LIMIT} most recent{" "}
              {status ? `${statusLabel} runs` : "runs"}
            </span>
          )}
          {sandbox && <span>Runtime: {sandbox} (isolated sandbox)</span>}
        </div>
      )}
      <Dialog
        ref={dialog}
        className="remote-plugins-panel"
        aria-label={
          replacing
            ? "Replace manifest"
            : panel
              ? PANEL_LABELS[panel.kind]
              : undefined
        }
        onClose={() => setPanel(null)}
      >
        {panel?.kind === "register" ? (
          <RegisterForm
            actions={actions}
            changed={changed}
            cancel={
              replacing
                ? () => open({ kind: "runner", id: replacing.id })
                : close
            }
            registered={(plugin) => {
              savedRunner(plugin);
              open({ kind: "runner", id: plugin.id });
            }}
            {...(replacing ? { replace: replacing } : {})}
          />
        ) : (
          panel && (
            <>
              {/* A message is one root too, so it keeps to the record's column. */}
              {panel.kind !== "run" && (problem || (!app && !runner)) && (
                <div>
                  {problem ? (
                    <p className="notice danger" role="alert">
                      {problem}
                    </p>
                  ) : settled !== revision ? (
                    <p className="module-status" role="status">
                      Loading {recordKind}…
                    </p>
                  ) : (
                    <p className="module-empty" role="status">
                      This {recordKind} is no longer available. It may have
                      been removed.
                    </p>
                  )}
                </div>
              )}
              {app && (
                <AppPanel
                  key={`${app.id}:${app.rowVersion}`}
                  app={app}
                  actions={actions}
                  changed={externalChanged}
                  confirm={confirm}
                  saved={savedApp}
                  removed={removed}
                />
              )}
              {runner && (
                <RunnerPanel
                  key={`${runner.id}:${runner.version}`}
                  plugin={runner}
                  actions={actions}
                  canManage={canManage}
                  changed={changed}
                  confirm={confirm}
                  saved={savedRunner}
                  removed={removed}
                  replace={() => open({ kind: "register", replace: runner })}
                  queued={(id) => {
                    show("runs");
                    open({ kind: "run", id });
                  }}
                />
              )}
              {panel.kind === "run" && (
                <RunPanel
                  key={panel.id}
                  id={panel.id}
                  revision={revision}
                  actions={actions}
                  canManage={canManage}
                  changed={changed}
                />
              )}
            </>
          )
        )}
      </Dialog>
    </section>
  );
}

function RegisterForm({
  actions,
  changed,
  cancel,
  registered,
  replace,
}: {
  actions: ActionClient;
  changed: () => void;
  cancel: () => void;
  registered: (plugin: Plugin) => void;
  replace?: Plugin;
}) {
  const [text, setText] = useState(replace ? json(replace.manifest) : ""),
    mutation = useMutation(actions, changed);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        let manifest: unknown;
        try {
          manifest = JSON.parse(text);
        } catch {
          mutation.setError("The manifest is not valid JSON");
          return;
        }
        void mutation.run(
          "remote-plugins.plugin.register",
          { manifest, expectedVersion: replace ? replace.version : null },
          (value) => registered(RemotePluginRecord.parse(value)),
        );
      }}
    >
      <h2>{replace ? "Replace manifest" : "Register a manifest"}</h2>
      <p>
        {replace
          ? `The new manifest replaces the one ${replace.manifest.name} runs today. The runner is disabled until you review what it may call and enable it again.`
          : "A registered manifest stays disabled until you review what it may call and enable it. To change a runner that is already registered, open it and choose Replace manifest."}
      </p>
      <fieldset className="record-fields" disabled={mutation.busy}>
        <label>
          Manifest JSON
          <textarea
            className="remote-plugins-json"
            required
            autoFocus
            rows={16}
            value={text}
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
      </fieldset>
      <div className="dialog-actions">
        <button type="button" className="quiet" onClick={cancel}>
          Cancel
        </button>
        <button className="primary" disabled={mutation.busy}>
          {replace ? "Replace" : "Register"}
        </button>
        <ActionError of={mutation.error} />
      </div>
    </form>
  );
}

function AppPanel({
  app,
  actions,
  changed,
  confirm,
  saved,
  removed,
}: {
  app: ExternalAppView;
  actions: ActionClient;
  changed: () => void;
  confirm: ModulePageProps["confirm"];
  saved: (app: ExternalAppView) => void;
  removed: () => void;
}) {
  const mutation = useMutation(actions, changed);
  const change = (name: string, done?: (value: unknown) => void) =>
    void mutation.run(
      name,
      { id: app.id, expectedVersion: app.rowVersion },
      done,
    );
  const save = (name: string) =>
    change(name, (value) => saved(ExternalAppView.parse(value)));
  return (
    <PanelRecord title={app.name} state={STATE[app.state]}>
      {app.description && (
        <p className="remote-plugins-panel-description">{app.description}</p>
      )}
      <dl className="record-properties">
        <dt>Version</dt>
        <dd>{app.version}</dd>
        <dt>Health</dt>
        <dd>
          <Badge of={HEALTH[app.healthStatus]} />
        </dd>
        {app.lastHealthCheckAt && (
          <>
            <dt>Last checked</dt>
            <dd>
              <Moment at={app.lastHealthCheckAt} />
            </dd>
          </>
        )}
        {app.lastHealthError && (
          <>
            <dt>Last error</dt>
            <dd>{app.lastHealthError}</dd>
          </>
        )}
        <dt>Base URL</dt>
        <dd>
          <code>{baseUrlOf(app)}</code>
        </dd>
        <dt>Agent identity</dt>
        <dd>
          <code>{app.agentId}</code>
        </dd>
        <dt>Subscribes to</dt>
        <dd>
          {app.subscribes.length ? <Names of={app.subscribes} /> : "None"}
        </dd>
        <dt>Updated</dt>
        <dd>
          <Moment at={app.updatedAt} />
        </dd>
      </dl>
      <p className="record-caption">
        Setup values, health checks and webhook deliveries are in the{" "}
        <a className="text-link" href="/catalog">
          App Catalog
        </a>
        .
      </p>
      <div className="dialog-actions">
        <button
          type="button"
          className="danger"
          disabled={mutation.busy}
          onClick={async () => {
            if (
              !(await confirm?.({
                title: "Remove this external app?",
                message: `${app.name} stops receiving webhooks and its queued deliveries are cancelled. Install it again from the App Catalog to bring it back.`,
                confirmLabel: "Remove",
                tone: "danger",
              }))
            )
              return;
            change("workspace.externalApp.remove", removed);
          }}
        >
          Remove
        </button>
        {app.enabled ? (
          <button
            type="button"
            disabled={mutation.busy}
            onClick={() => save("workspace.externalApp.disable")}
          >
            Disable
          </button>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={mutation.busy}
            onClick={() => save("workspace.externalApp.enable")}
          >
            Enable
          </button>
        )}
        <ActionError of={mutation.error} />
      </div>
    </PanelRecord>
  );
}

function RunnerPanel({
  plugin,
  actions,
  canManage,
  changed,
  confirm,
  saved,
  removed,
  replace,
  queued,
}: {
  plugin: Plugin;
  actions: ActionClient;
  canManage: boolean;
  changed: () => void;
  confirm: ModulePageProps["confirm"];
  saved: (plugin: Plugin) => void;
  removed: () => void;
  replace: () => void;
  queued: (id: string) => void;
}) {
  // The run form reports its own errors beside its button; the action bar reports the bar's.
  const m = plugin.manifest,
    mutation = useMutation(actions, changed),
    queue = useMutation(actions, changed),
    busy = mutation.busy || queue.busy,
    [command, setCommand] = useState(m.commands[0]?.name ?? ""),
    [input, setInput] = useState("{}");
  const submit = useRef<HTMLButtonElement>(null);
  // An error appears above the button it follows, so bring that button back into view.
  useEffect(() => {
    if (queue.error) submit.current?.scrollIntoView({ block: "nearest" });
  }, [queue.error]);
  const change = (name: string, done?: (value: unknown) => void) =>
    void mutation.run(
      name,
      { id: plugin.id, expectedVersion: plugin.version },
      done,
    );
  const save = (name: string) =>
    change(name, (value) => saved(RemotePluginRecord.parse(value)));
  const description = m.commands.find((c) => c.name === command)?.description;
  return (
    <PanelRecord title={m.name} state={STATE[plugin.state]}>
      {m.description && (
        <p className="remote-plugins-panel-description">{m.description}</p>
      )}
      <dl className="record-properties">
        <dt>Manifest version</dt>
        <dd>{m.version}</dd>
        <dt>Runs as</dt>
        <dd>
          <code>{plugin.agentId}</code>
        </dd>
        <dt>Executes</dt>
        <dd>
          <code className="remote-plugins-digest">
            {m.runtime.kind === "image"
              ? m.runtime.image
              : `artifact sha256:${m.runtime.sha256}`}
          </code>
        </dd>
        <dt>Time limit</dt>
        <dd>{number(m.limits.timeoutSeconds)} s</dd>
        <dt>Result limit</dt>
        <dd>{number(m.limits.maxResultBytes)} bytes</dd>
        <dt>Updated</dt>
        <dd>
          <Moment at={plugin.updatedAt} />
        </dd>
      </dl>
      <Section title="Actions it may call">
        {plugin.capabilities.length === 0 ? (
          <p className="module-empty">None. It can only report its result.</p>
        ) : (
          <div className="table-scroll">
            <table className="list-table">
              <thead>
                <tr>
                  <th>Action</th>
                  <th>Kind</th>
                  <th>Permission</th>
                </tr>
              </thead>
              <tbody>
                {plugin.capabilities.map((c) => (
                  <tr key={c.action}>
                    <td>
                      <Name of={c.action} />
                      {!c.available && (
                        <>
                          {" "}
                          <span className="badge warn">No longer installed</span>
                        </>
                      )}
                    </td>
                    <td>
                      {c.mutation === null ? "—" : c.mutation ? "Change" : "Read"}
                    </td>
                    <td className="muted">{c.permission ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      <Section
        title="Events it asks for"
        note="Listed for review only. A command runner runs when an owner queues a command; install an external app to receive event webhooks."
      >
        {m.capabilities.events.length ? (
          <p>
            <Names of={m.capabilities.events} />
          </p>
        ) : (
          <p className="module-empty">None.</p>
        )}
      </Section>
      {canManage && plugin.state === "enabled" && (
        <Section
          title="Run a command"
          note="The input is checked against the command's input schema."
        >
          <form
            className="remote-plugins-run-form"
            onSubmit={(e) => {
              e.preventDefault();
              let parsed: unknown;
              try {
                parsed = JSON.parse(input);
              } catch {
                queue.setError("The input is not valid JSON");
                return;
              }
              void queue.run(
                "remote-plugins.run.create",
                {
                  pluginId: plugin.id,
                  command,
                  input: parsed,
                },
                (value) => queued(RemoteRunRecord.parse(value).id),
              );
            }}
          >
            <fieldset className="record-fields" disabled={busy}>
              <label>
                Command
                <select
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                >
                  {m.commands.map((c) => (
                    <option key={c.name} value={c.name}>
                      {c.name}
                    </option>
                  ))}
                </select>
                {description && (
                  <span className="record-caption">{description}</span>
                )}
              </label>
              <label>
                Input JSON
                <textarea
                  className="remote-plugins-json"
                  rows={4}
                  value={input}
                  spellCheck={false}
                  onChange={(e) => setInput(e.target.value)}
                />
              </label>
            </fieldset>
            {queue.error && (
              <p className="notice danger" role="alert">
                {queue.error}
              </p>
            )}
            <button
              ref={submit}
              className="primary"
              disabled={busy}
            >
              Queue run
            </button>
          </form>
        </Section>
      )}
      {canManage && (
        <div className="dialog-actions">
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={async () => {
              if (
                !(await confirm?.({
                  title: "Remove this command runner?",
                  message: `${m.name} can no longer be run. Its run history is kept.`,
                  confirmLabel: "Remove",
                  tone: "danger",
                }))
              )
                return;
              change("remote-plugins.plugin.remove", removed);
            }}
          >
            Remove
          </button>
          <button type="button" disabled={busy} onClick={replace}>
            Replace manifest
          </button>
          {plugin.state === "disabled" ? (
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => save("remote-plugins.plugin.enable")}
            >
              Enable with my permissions
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => save("remote-plugins.plugin.disable")}
            >
              Disable
            </button>
          )}
          <ActionError of={mutation.error} />
        </div>
      )}
    </PanelRecord>
  );
}

function RunPanel({
  id,
  revision,
  actions,
  canManage,
  changed,
}: {
  id: string;
  revision: number;
  actions: ActionClient;
  canManage: boolean;
  changed: () => void;
}) {
  const [detail, setDetail] = useState<Detail | null>(null),
    [error, setError] = useState(""),
    mutation = useMutation(actions, changed);
  useEffect(() => {
    let active = true;
    actions
      .execute("remote-plugins.run.get", { id })
      .then((d) => {
        if (!active) return;
        setDetail(RemoteRunDetail.parse(d));
        setError("");
      })
      .catch((e) => active && setError(errorText(e)));
    return () => {
      active = false;
    };
  }, [actions, id, revision]);
  if (error || !detail)
    return (
      <div>
        {error ? (
          <p className="notice danger" role="alert">
            {error}
          </p>
        ) : (
          <p className="module-status" role="status">
            Loading run…
          </p>
        )}
      </div>
    );
  const { run, receipts } = detail;
  const versioned = { id: run.id, expectedVersion: run.version };
  const active = ["queued", "leased", "running"].includes(run.status);
  const uncertain = run.status === "uncertain";
  return (
    <PanelRecord
      title={`${run.pluginName} · ${run.command}`}
      state={RUN_STATUS[run.status]}
    >
      {uncertain && (
        <div className="notice warn" role="status">
          <Warning size={16} aria-hidden="true" />
          <span>
            {canManage
              ? "The outcome is unknown. Review the changes below, then close the run or retry it. A retry reuses the run ID, so the plugin's retry keys replay instead of repeating changes."
              : "The outcome is unknown. A workspace owner can review the changes below, then close the run or retry it."}
          </span>
        </div>
      )}
      <dl className="record-properties">
        <dt>Runner</dt>
        <dd>
          {run.pluginName} {run.manifestVersion}
        </dd>
        <dt>Created</dt>
        <dd>
          <Moment at={run.createdAt} />
        </dd>
        <dt>Attempts</dt>
        <dd>{run.attempts}</dd>
        {run.adapter && (
          <>
            <dt>Runtime</dt>
            <dd>{run.adapter}</dd>
          </>
        )}
        {run.leaseExpiresAt && (
          <>
            <dt>Lease until</dt>
            <dd>
              <Moment at={run.leaseExpiresAt} />
            </dd>
          </>
        )}
        {run.usage?.durationMs !== undefined && (
          <>
            <dt>Duration</dt>
            <dd>
              {number(run.usage.durationMs)} ms{" "}
              <small>reported by the plugin</small>
            </dd>
          </>
        )}
        {run.usage?.gatewayCalls !== undefined && (
          <>
            <dt>Gateway calls</dt>
            <dd>
              {number(run.usage.gatewayCalls)}{" "}
              <small>reported by the plugin</small>
            </dd>
          </>
        )}
      </dl>
      {run.error && (
        <Section title="Error">
          <p>
            <code>{run.error.code}</code> {run.error.message}
          </p>
        </Section>
      )}
      <Section title="Input">
        <pre className="remote-plugins-code">{json(run.input)}</pre>
      </Section>
      {run.status === "completed" && (
        <Section title="Result">
          <pre className="remote-plugins-code">{json(run.result)}</pre>
        </Section>
      )}
      <Section
        title="Changes it made"
        note="Receipts of the actions this run called through the gateway. Read actions leave no receipt."
      >
        {receipts.length === 0 ? (
          <p className="module-empty">No changes recorded.</p>
        ) : (
          <div className="table-scroll">
            <table className="list-table">
              <thead>
                <tr>
                  <th>Action</th>
                  <th>Time</th>
                </tr>
              </thead>
              <tbody>
                {receipts.map((r) => (
                  <tr key={r.key}>
                    <td>
                      <Name of={r.action} />
                    </td>
                    <td>
                      <Moment at={r.createdAt} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      {(active || (uncertain && canManage)) && (
        <div className="dialog-actions">
          {active && canManage && (
            <button
              type="button"
              className="danger"
              disabled={mutation.busy}
              onClick={() =>
                void mutation.run("remote-plugins.run.cancel", versioned)
              }
            >
              Cancel run
            </button>
          )}
          {active && (
            <button type="button" className="quiet" onClick={changed}>
              Refresh
            </button>
          )}
          {uncertain && (
            <>
              <button
                type="button"
                disabled={mutation.busy}
                onClick={() =>
                  void mutation.run("remote-plugins.run.reconcile", {
                    ...versioned,
                    resolution: "failed",
                  })
                }
              >
                Close as failed
              </button>
              <button
                type="button"
                disabled={mutation.busy}
                onClick={() =>
                  void mutation.run("remote-plugins.run.reconcile", {
                    ...versioned,
                    resolution: "retry",
                  })
                }
              >
                Retry
              </button>
            </>
          )}
          <ActionError of={mutation.error} />
        </div>
      )}
    </PanelRecord>
  );
}

export const webModule = {
  manifest,
  title: "Remote Plugins",
  description:
    "Review, enable and run plugins that execute outside the workspace.",
  icon: Plug,
  component: RemotePluginsPage,
  layout: "workspace",
} satisfies WebModule;
