import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { Plug } from "@phosphor-icons/react/Plug";
import {
  ExternalAppCatalogState,
  RemotePluginOverview,
  RemotePluginRecord,
  RemoteRunDetail,
  RemoteRunRecord,
  resolveExternalAppBaseUrl,
  type ExternalAppView,
} from "@owneverything/contracts";
import {
  BADGE_REFRESH_EVENT,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";
import "./web.css";

type Plugin = z.infer<typeof RemotePluginRecord>;
type Run = z.infer<typeof RemoteRunRecord>;
type Detail = z.infer<typeof RemoteRunDetail>;

const errorText = (e: unknown) =>
  e instanceof Error ? e.message : "Unable to complete the operation";
const json = (value: unknown) => JSON.stringify(value, null, 2);

/** One retry key per distinct request, reused after a lost response. */
function useMutation(actions: ActionClient | undefined, changed: () => void) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const retry = useRef<{ fingerprint: string; key: string } | null>(null);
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
        done?.(value);
        changed();
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy(false);
      }
    },
  };
}

function RemotePluginsPage({ actions }: ModulePageProps) {
  const [overview, setOverview] =
      useState<z.infer<typeof RemotePluginOverview> | null>(null),
    [externalApps, setExternalApps] = useState<ExternalAppView[]>([]),
    [runs, setRuns] = useState<Run[]>([]),
    [selected, setSelected] = useState<string | null>(null),
    [revision, setRevision] = useState(0),
    [error, setError] = useState("");
  const changed = () => setRevision((r) => r + 1);
  const externalChanged = () => {
    changed();
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
    }
  };
  const canManage = !!actions?.permissions.includes("remote-plugins:manage");
  const canManageApps = !!actions?.permissions.includes("app:manage");
  const extMutation = useMutation(actions, externalChanged);
  useEffect(() => {
    if (!actions) return;
    let active = true;
    Promise.all([
      actions.execute("remote-plugins.overview.get", {}),
      actions.execute("remote-plugins.run.list", { limit: 50 }),
      canManageApps
        ? actions
            .execute("workspace.externalApp.list", {})
            .then((res) => ExternalAppCatalogState.parse(res).apps)
            .catch(() => [] as ExternalAppView[])
        : Promise.resolve([] as ExternalAppView[]),
    ])
      .then(([o, r, ext]) => {
        if (!active) return;
        setOverview(RemotePluginOverview.parse(o));
        setRuns(z.array(RemoteRunRecord).parse(r));
        setExternalApps(ext);
        setError("");
      })
      .catch((e) => active && setError(errorText(e)));
    return () => {
      active = false;
    };
  }, [actions, canManageApps, revision]);

  if (!actions)
    return (
      <section className="module-page remote-plugins-page">
        <h1>Remote Plugins</h1>
        <p>
          Remote plugins run outside the application and call the workspace only
          through a per-run credential. They need a configured workspace with a
          database; nothing can be registered or run in this demo.
        </p>
      </section>
    );
  return (
    <section className="module-page remote-plugins-page">
      <div className="page-heading">
        <div>
          <div className="project-context">Extensions</div>
          <h1>Remote Plugins</h1>
          <p>
            Reviewed code that runs outside the application with no database
            access. Every effect goes through the actions it declares.
          </p>
        </div>
        <button className="quiet" onClick={changed}>Refresh</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {overview && <RuntimeNotice runtime={overview.runtime} />}
      <h2>External Applications (app.json)</h2>
      {extMutation.error && <p role="alert">{extMutation.error}</p>}
      {externalApps.length === 0 ? (
        <p className="remote-plugins-empty">
          No external apps are installed yet. Install one in 1 click from{" "}
          <a href="/catalog">App Catalog</a>.
        </p>
      ) : (
        externalApps.map((app) => (
          <article key={`${app.id}:${app.rowVersion}`} className="remote-plugins-card">
            <header>
              <h3>
                {app.name} <small>v{app.version}</small>
              </h3>
              <span className={`remote-plugins-status is-${app.state}`}>
                {app.state}
              </span>
            </header>
            {app.description && <p>{app.description}</p>}
            <dl>
              <dt>Base URL</dt>
              <dd>
                <code>
                  {app.baseUrl ??
                    resolveExternalAppBaseUrl(app.manifest) ??
                    "Not configured"}
                </code>
              </dd>
              <dt>Agent identity</dt>
              <dd>
                <code>{app.agentId}</code>
              </dd>
              <dt>Health</dt>
              <dd>{app.healthStatus}</dd>
              <dt>Subscribes</dt>
              <dd>
                {app.subscribes.length ? app.subscribes.join(", ") : "None"}
              </dd>
            </dl>
            {canManageApps && (
              <div className="remote-plugins-controls">
                {app.enabled ? (
                  <button
                    className="danger"
                    disabled={extMutation.busy}
                    onClick={() =>
                      void extMutation.run("workspace.externalApp.disable", {
                        id: app.id,
                        expectedVersion: app.rowVersion,
                      })
                    }
                  >
                    Disable
                  </button>
                ) : (
                  <button
                    className="primary"
                    disabled={extMutation.busy}
                    onClick={() =>
                      void extMutation.run("workspace.externalApp.enable", {
                        id: app.id,
                        expectedVersion: app.rowVersion,
                      })
                    }
                  >
                    Enable
                  </button>
                )}
                <button
                  className="danger"
                  disabled={extMutation.busy}
                  onClick={() =>
                    void extMutation.run("workspace.externalApp.remove", {
                      id: app.id,
                      expectedVersion: app.rowVersion,
                    })
                  }
                >
                  Remove
                </button>
              </div>
            )}
          </article>
        ))
      )}
      <h2>Command Runners (Legacy)</h2>
      {canManage && <Register actions={actions} changed={changed} />}
      {overview?.plugins.length === 0 && (
        <p className="remote-plugins-empty">No remote plugins are registered.</p>
      )}
      {overview?.plugins.map((p) => (
        <PluginCard
          key={`${p.id}:${p.version}`}
          plugin={p}
          actions={actions}
          canManage={canManage}
          changed={changed}
        />
      ))}
      <h2>Runs</h2>
      {runs.length === 0 ? (
        <p className="remote-plugins-empty">No runs yet.</p>
      ) : (
        <table className="remote-plugins-runs">
          <thead>
            <tr>
              <th>Created</th>
              <th>Plugin</th>
              <th>Command</th>
              <th>Status</th>
              <th>Attempts</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr
                key={r.id}
                aria-selected={selected === r.id}
                onClick={() => setSelected(r.id)}
              >
                <td>
                  <button
                    className="remote-plugins-link"
                    onClick={() => setSelected(r.id)}
                  >
                    {new Date(r.createdAt).toLocaleString()}
                  </button>
                </td>
                <td>
                  {r.pluginName} {r.manifestVersion}
                </td>
                <td>{r.command}</td>
                <td>
                  <span className={`remote-plugins-status is-${r.status}`}>
                    {r.status}
                  </span>
                </td>
                <td>{r.attempts}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {selected && (
        <RunPanel
          key={`${selected}:${revision}`}
          id={selected}
          actions={actions}
          canManage={canManage}
          changed={changed}
          close={() => setSelected(null)}
        />
      )}
    </section>
  );
}

function RuntimeNotice({
  runtime,
}: {
  runtime: z.infer<typeof RemotePluginOverview>["runtime"];
}) {
  if (!runtime.adapter)
    return (
      <p className="remote-plugins-runtime is-missing">
        No runtime adapter is configured. Runs stay queued until an operator
        configures one and starts the remote plugin worker.
      </p>
    );
  return (
    <p
      className={`remote-plugins-runtime ${runtime.isolated ? "is-isolated" : "is-unisolated"}`}
    >
      Runtime: <strong>{runtime.adapter}</strong>
      {runtime.isolated
        ? " (isolated sandbox)"
        : " — not isolated. Plugins run as the worker's operating system user. Use it for development only."}
    </p>
  );
}

function Register({
  actions,
  changed,
}: {
  actions: ActionClient;
  changed: () => void;
}) {
  const [text, setText] = useState(""),
    [replace, setReplace] = useState(""),
    mutation = useMutation(actions, changed);
  return (
    <details className="remote-plugins-register">
      <summary>Register a manifest</summary>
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
            {
              manifest,
              expectedVersion: replace ? Number(replace) : null,
            },
            () => setText(""),
          );
        }}
      >
        <label>
          Manifest JSON
          <textarea
            required
            rows={10}
            value={text}
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <label>
          Replacing an existing plugin? Its current version
          <input
            inputMode="numeric"
            pattern="[0-9]*"
            value={replace}
            onChange={(e) => setReplace(e.target.value)}
            placeholder="Leave empty for a new plugin"
          />
        </label>
        <p>
          A registered or replaced manifest stays disabled until you review its
          capabilities below and enable it.
        </p>
        <button className="primary" disabled={mutation.busy}>
          Register
        </button>
        {mutation.error && <p role="alert">{mutation.error}</p>}
      </form>
    </details>
  );
}

function PluginCard({
  plugin,
  actions,
  canManage,
  changed,
}: {
  plugin: Plugin;
  actions: ActionClient;
  canManage: boolean;
  changed: () => void;
}) {
  const m = plugin.manifest,
    mutation = useMutation(actions, changed),
    [command, setCommand] = useState(m.commands[0]?.name ?? ""),
    [input, setInput] = useState("{}");
  const change = (name: string) =>
    void mutation.run(name, { id: plugin.id, expectedVersion: plugin.version });
  return (
    <article className="remote-plugins-card">
      <header>
        <h2>
          {m.name} <small>{m.version}</small>
        </h2>
        <span className={`remote-plugins-status is-${plugin.state}`}>
          {plugin.state}
        </span>
      </header>
      {m.description && <p>{m.description}</p>}
      <dl>
        <dt>Runs as</dt>
        <dd>
          <code>{plugin.agentId}</code>
        </dd>
        <dt>Executes</dt>
        <dd>
          <code>
            {m.runtime.kind === "image"
              ? m.runtime.image
              : `artifact sha256:${m.runtime.sha256}`}
          </code>
        </dd>
        <dt>Limits</dt>
        <dd>
          {m.limits.timeoutSeconds}s, results up to {m.limits.maxResultBytes}{" "}
          bytes
        </dd>
      </dl>
      <h3>Actions it may call</h3>
      {plugin.capabilities.length === 0 ? (
        <p>None. It can only report its result.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Action</th>
              <th>Kind</th>
              <th>Permission</th>
              <th>Available</th>
            </tr>
          </thead>
          <tbody>
            {plugin.capabilities.map((c) => (
              <tr key={c.action}>
                <td>
                  <code>{c.action}</code>
                </td>
                <td>
                  {c.mutation === null ? "—" : c.mutation ? "change" : "read"}
                </td>
                <td>{c.permission ?? "—"}</td>
                <td>{c.available ? "yes" : "no longer installed"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h3>Events it subscribes to</h3>
      <p>
        {m.capabilities.events.length
          ? m.capabilities.events.join(", ")
          : "None."}{" "}
        Command runners execute on explicit run creation; use External
        Applications (<code>app.json</code>) for signed outbound event webhook
        subscriptions.
      </p>
      {canManage && (
        <div className="remote-plugins-controls">
          {plugin.state === "disabled" ? (
            <button
              className="primary"
              disabled={mutation.busy}
              onClick={() => change("remote-plugins.plugin.enable")}
            >
              Enable with my permissions
            </button>
          ) : (
            <button
              className="danger"
              disabled={mutation.busy}
              onClick={() => change("remote-plugins.plugin.disable")}
            >
              Disable
            </button>
          )}
          <button
            className="danger"
            disabled={mutation.busy}
            onClick={() => change("remote-plugins.plugin.remove")}
          >
            Remove
          </button>
          <span className="remote-plugins-version">version {plugin.version}</span>
        </div>
      )}
      {canManage && plugin.state === "enabled" && (
        <form
          className="remote-plugins-run-form"
          onSubmit={(e) => {
            e.preventDefault();
            let parsed: unknown;
            try {
              parsed = JSON.parse(input);
            } catch {
              mutation.setError("The input is not valid JSON");
              return;
            }
            void mutation.run("remote-plugins.run.create", {
              pluginId: plugin.id,
              command,
              input: parsed,
            });
          }}
        >
          <label>
            Command
            <select value={command} onChange={(e) => setCommand(e.target.value)}>
              {m.commands.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Input JSON
            <textarea
              rows={3}
              value={input}
              spellCheck={false}
              onChange={(e) => setInput(e.target.value)}
            />
          </label>
          <button disabled={mutation.busy}>Queue run</button>
        </form>
      )}
      {mutation.error && <p role="alert">{mutation.error}</p>}
    </article>
  );
}

function RunPanel({
  id,
  actions,
  canManage,
  changed,
  close,
}: {
  id: string;
  actions: ActionClient;
  canManage: boolean;
  changed: () => void;
  close: () => void;
}) {
  const [detail, setDetail] = useState<Detail | null>(null),
    [error, setError] = useState(""),
    mutation = useMutation(actions, changed);
  useEffect(() => {
    let active = true;
    actions
      .execute("remote-plugins.run.get", { id })
      .then((d) => active && setDetail(RemoteRunDetail.parse(d)))
      .catch((e) => active && setError(errorText(e)));
    return () => {
      active = false;
    };
  }, [actions, id]);
  if (error) return <p role="alert">{error}</p>;
  if (!detail) return <p>Loading run…</p>;
  const { run, receipts } = detail;
  const versioned = { id: run.id, expectedVersion: run.version };
  return (
    <aside className="remote-plugins-panel" aria-label="Run details">
      <header>
        <h2>
          {run.pluginName} · {run.command}
        </h2>
        <button className="quiet" onClick={close}>Close</button>
      </header>
      <p>
        <span className={`remote-plugins-status is-${run.status}`}>
          {run.status}
        </span>{" "}
        attempt {run.attempts}
        {run.adapter ? ` on ${run.adapter}` : ""}
        {run.leaseExpiresAt
          ? `, lease until ${new Date(run.leaseExpiresAt).toLocaleTimeString()}`
          : ""}
      </p>
      <h3>Input</h3>
      <pre>{json(run.input)}</pre>
      {run.status === "completed" && (
        <>
          <h3>Result</h3>
          <pre>{json(run.result)}</pre>
        </>
      )}
      {run.error && (
        <>
          <h3>Error</h3>
          <p>
            <code>{run.error.code}</code> {run.error.message}
          </p>
        </>
      )}
      {run.usage && (
        <p className="remote-plugins-usage">
          Reported by the plugin: {json(run.usage)}
        </p>
      )}
      <h3>Actions it called through the gateway</h3>
      {receipts.length === 0 ? (
        <p>No changes recorded. Read actions leave no receipt.</p>
      ) : (
        <ul>
          {receipts.map((r) => (
            <li key={r.key}>
              <code>{r.action}</code> at{" "}
              {new Date(r.createdAt).toLocaleTimeString()}
            </li>
          ))}
        </ul>
      )}
      {canManage && ["queued", "leased", "running"].includes(run.status) && (
        <button
          disabled={mutation.busy}
          onClick={() => void mutation.run("remote-plugins.run.cancel", versioned)}
        >
          Cancel run
        </button>
      )}
      {canManage && run.status === "uncertain" && (
        <div className="remote-plugins-controls">
          <p>
            The outcome is unknown. Review the receipts above, then close the
            run or retry it. A retry reuses the run ID, so the plugin's retry
            keys replay instead of repeating changes.
          </p>
          <button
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
        </div>
      )}
      {mutation.error && <p role="alert">{mutation.error}</p>}
    </aside>
  );
}

export const webModule = {
  manifest,
  title: "Remote Plugins",
  description: "Review, enable and run plugins that execute outside the app.",
  icon: Plug,
  component: RemotePluginsPage,
} satisfies WebModule;
