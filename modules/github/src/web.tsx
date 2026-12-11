import "./github.css";
import { BookBookmark } from "@phosphor-icons/react/BookBookmark";
import { Eye } from "@phosphor-icons/react/Eye";
import { GithubLogo } from "@phosphor-icons/react/GithubLogo";
import { Plus } from "@phosphor-icons/react/Plus";
import { Pulse } from "@phosphor-icons/react/Pulse";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  GitHubItemPage,
  GitHubMemberLogin,
  GitHubRepository,
  GitHubResult,
} from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";
import { GitHubItemRecord } from "./item-record.tsx";
import { GitHubHome, LinkedGitHubSection } from "./linked-section.tsx";
import {
  ItemTable,
  kindIcons,
  stateLabels,
  useLiveRevision,
  type Item,
} from "./web-shared.tsx";
import { Owen } from "@owneverything/ui";

type Repository = z.infer<typeof GitHubRepository>;
const PAGE = 50;

/**
 * The sidebar's views. An activity view lists one kind of record (or all of
 * them) and names the states it can be filtered by; a setup view has none.
 */
const views = [
  {
    key: "all",
    label: "All activity",
    icon: Pulse,
    states: ["open", "closed", "merged", "published", "completed"],
  },
  {
    key: "pull_request",
    label: "Pull requests",
    icon: kindIcons.pull_request,
    states: ["open", "closed", "merged"],
  },
  { key: "issue", label: "Issues", icon: kindIcons.issue, states: ["open", "closed"] },
  { key: "release", label: "Releases", icon: kindIcons.release, states: [] },
  { key: "workflow_run", label: "Workflow runs", icon: kindIcons.workflow_run, states: [] },
  { key: "repositories", label: "Repositories", icon: BookBookmark },
  { key: "reviews", label: "Review requests", icon: Eye },
];

function GitHubPage(props: ModulePageProps) {
  return props.actions ? (
    <LiveGitHub {...props} actions={props.actions} />
  ) : (
    <section className="module-page" aria-labelledby="github-title">
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="github-title">GitHub</h1>
        </div>
      </header>
      <div className="view-body">
        <div className="empty-state">
          <GithubLogo size={20} aria-hidden="true" />
          <h2>Sign in to review GitHub activity</h2>
          <p>This preview contains no GitHub data.</p>
        </div>
      </div>
    </section>
  );
}

function LiveGitHub({
  actions,
  records,
  viewState,
  navigation,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [local, setLocal] = useState<Readonly<Record<string, unknown>>>({});
  const link = viewState?.value ?? local;
  const view = views.find((entry) => entry.key === link["view"]) ?? views[0]!;
  const kind = view.states && view.key !== "all" ? view.key : undefined;
  const repositoryId = z.uuid().safeParse(link["repository"]).data ?? "";
  const state = view.states?.find((entry) => entry === link["state"]) ?? "";

  const [repos, setRepos] = useState<Repository[] | null>(null);
  const [reposError, setReposError] = useState("");
  // The loaded list remembers which view and filters it answers, so a changed
  // list never shows the previous one's rows; a refresh keeps them until it lands.
  const listKey = `${view.key}:${repositoryId}:${state}`;
  const [list, setList] = useState<{
    key: string;
    rows: Item[];
    cursor: string | null;
  } | null>(null);
  const rows = list?.key === listKey ? list.rows : null;
  const cursor = list?.key === listKey ? list.cursor : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<Repository | null>(null);
  const [formRevision, setFormRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const epoch = useRef(0);
  const paged = useRef(false);
  const live = useLiveRevision();
  const canConfigure = actions.permissions.includes("github:configure");
  // Where GitHub sends deliveries. The origin is only known in the browser.
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  const address = `${origin}/api/github/events`;

  /** Keeps the view and its filters in the link, so a reload or a shared link returns here. */
  function show(next: { view?: string; repository?: string; state?: string }) {
    const value = Object.fromEntries(
      Object.entries({ view: view.key, repository: repositoryId, state, ...next }).filter(
        ([key, entry]) => entry && !(key === "view" && entry === "all"),
      ),
    );
    setLocal(value);
    viewState?.replace(value);
  }
  function open(repository: Repository | null) {
    setEditing(repository);
    setFormRevision((value) => value + 1);
    dialog.current?.showModal();
  }
  const query = (after?: string) => ({
    limit: PAGE,
    ...(repositoryId ? { repositoryId } : {}),
    ...(kind ? { kind } : {}),
    ...(state ? { state } : {}),
    ...(after ? { cursor: after } : {}),
  });

  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("github.repository.list", {})
      .then((value) => {
        if (cancelled) return;
        setRepos(z.array(GitHubRepository).parse(value));
        setReposError("");
      })
      .catch((cause) => {
        if (!cancelled) setReposError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, revision]);
  useEffect(() => {
    if (!view.states) {
      setBusy(false);
      return;
    }
    const current = ++epoch.current;
    setError("");
    setBusy(true);
    void actions
      .execute("github.item.list", query())
      .then((value) => {
        if (current !== epoch.current) return;
        const page = GitHubItemPage.parse(value);
        setList({ key: listKey, rows: page.rows, cursor: page.nextCursor });
        paged.current = false;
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
  }, [actions, listKey, revision, records?.revision]);
  // Changes show up on their own. A list read past its first page waits for Refresh.
  useEffect(() => {
    if (live && (!view.states || !paged.current)) setRevision((value) => value + 1);
  }, [live]);

  async function more() {
    if (!rows || !cursor || busy) return;
    const current = epoch.current;
    setBusy(true);
    try {
      const page = GitHubItemPage.parse(await actions.execute("github.item.list", query(cursor)));
      if (current !== epoch.current) return;
      setList({
        key: listKey,
        rows: [...rows, ...page.rows.filter((row) => !rows.some((old) => old.id === row.id))],
        cursor: page.nextCursor,
      });
      paged.current = true;
    } catch (cause) {
      if (current === epoch.current) setError(errorText(cause));
    } finally {
      if (current === epoch.current) setBusy(false);
    }
  }

  const navItem = (entry: (typeof views)[number]) => (
    <button
      key={entry.key}
      type="button"
      className="side-nav-item"
      aria-current={entry === view ? "page" : undefined}
      onClick={() => {
        show({
          view: entry.key,
          repository: entry.states ? repositoryId : "",
          state: entry.states?.find((value) => value === state) ?? "",
        });
        navigation?.close();
      }}
    >
      <entry.icon size={16} aria-hidden="true" />
      <span>{entry.label}</span>
    </button>
  );
  const nav = (
    <nav aria-label="GitHub views">
      <div className="side-nav-group">
        <p className="side-nav-label">Activity</p>
        {views.filter((entry) => entry.states).map(navItem)}
      </div>
      <div className="side-nav-group">
        <p className="side-nav-label">Setup</p>
        {views.filter((entry) => !entry.states).map(navItem)}
      </div>
    </nav>
  );

  const count = view.states
    ? rows?.length
      ? `${rows.length}${cursor ? "+" : ""}`
      : ""
    : view.key === "repositories" && repos?.length
      ? String(repos.length)
      : "";
  const filtered = Boolean(repositoryId || state);
  const noun = kind ? view.label.toLowerCase() : "GitHub activity";
  // An empty list waits for the repositories, which decide what its empty state says.
  const loading = rows ? !rows.length && !repos && !reposError : !error;

  return (
    <section className="module-page github-page" aria-labelledby="github-title">
      {navigation?.render(nav)}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="github-title" ref={title} tabIndex={-1}>
            {view.label}
          </h1>
          {count && <span className="count">{count}</span>}
        </div>
        {view.key !== "reviews" && (
          <div className="toolbar-actions">
            <button
              type="button"
              className="quiet"
              aria-label="Refresh GitHub"
              aria-disabled={busy}
              aria-busy={busy}
              onClick={() => {
                if (!busy) setRevision((value) => value + 1);
              }}
            >
              Refresh
            </button>
            {!view.states && canConfigure && (
              <button type="button" className="primary" onClick={() => open(null)}>
                <Plus size={14} weight="bold" aria-hidden="true" />
                Connect a repository
              </button>
            )}
          </div>
        )}
      </header>
      {view.states ? (
        <>
          <div className="view-toolbar">
            <div className="view-toolbar-group">
              <select
                className={`quiet${repositoryId ? " is-active" : ""}`}
                aria-label="Repository"
                value={repositoryId}
                onChange={(event) => show({ repository: event.target.value })}
              >
                <option value="">All repositories</option>
                {repos?.map((repository) => (
                  <option key={repository.id} value={repository.id}>
                    {repository.owner}/{repository.name}
                  </option>
                ))}
                {repositoryId && repos && !repos.some((entry) => entry.id === repositoryId) && (
                  <option value={repositoryId}>Unknown repository</option>
                )}
              </select>
              {view.states.length > 0 && (
                <select
                  className={`quiet${state ? " is-active" : ""}`}
                  aria-label="State"
                  value={state}
                  onChange={(event) => show({ state: event.target.value })}
                >
                  <option value="">Any state</option>
                  {view.states.map((value) => (
                    <option key={value} value={value}>
                      {stateLabels[value]}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>
          {(error || reposError) && (
            <p className="notice danger" role="alert">
              {error || reposError}
            </p>
          )}
          {loading && (
            <p className="module-status" role="status">
              <Owen state="spin" className="oe-owen-inline" />
              Loading GitHub activity…
            </p>
          )}
          <div className="view-body" aria-busy={busy}>
            {rows?.length ? (
              <ItemTable rows={rows} kind={kind} records={records} />
            ) : (
              rows &&
              !loading &&
              !error && (
                <div className="empty-state">
                  <view.icon size={20} aria-hidden="true" />
                  {filtered ? (
                    <>
                      <h2>No {noun} for these filters</h2>
                      <p>Nothing recorded matches the repository and state you chose.</p>
                      <button
                        type="button"
                        onClick={() => {
                          show({ repository: "", state: "" });
                          title.current?.focus();
                        }}
                      >
                        Clear filters
                      </button>
                    </>
                  ) : repos?.length === 0 ? (
                    <>
                      <h2>No repositories connected</h2>
                      <p>
                        {canConfigure
                          ? "Connect a repository to record its pull requests, issues, releases and workflow runs."
                          : "Pull requests, issues, releases and workflow runs appear here once a workspace owner connects a repository."}
                      </p>
                      {canConfigure && (
                        <button type="button" className="primary" onClick={() => open(null)}>
                          Connect a repository
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <h2>No {noun} recorded yet</h2>
                      <p>
                        {kind ? view.label : "Pull requests, issues, releases and workflow runs"}{" "}
                        appear here as signed webhook deliveries arrive.
                        {canConfigure &&
                          " Nothing arrives until the repository's webhook is added on GitHub."}
                      </p>
                      {canConfigure && (
                        <button
                          type="button"
                          className="quiet"
                          onClick={() => {
                            show({ view: "repositories", repository: "", state: "" });
                            title.current?.focus();
                          }}
                        >
                          Open repositories
                        </button>
                      )}
                    </>
                  )}
                </div>
              )
            )}
          </div>
          {cursor && rows && (
            <div className="view-footer">
              <span>
                {rows.length}+ {kind ? view.label.toLowerCase() : "records"}
              </span>
              <button
                type="button"
                className="quiet"
                disabled={busy}
                onClick={() => void more()}
              >
                Load more
              </button>
            </div>
          )}
        </>
      ) : view.key === "repositories" ? (
        <>
          <p className="view-description">
            Webhooks post to <code>{address}</code> and are verified with the secret
            the operator set on the server.
          </p>
          {reposError && (
            <p className="notice danger" role="alert">
              {reposError}
            </p>
          )}
          {!repos && !reposError && (
            <p className="module-status" role="status">
              <Owen state="spin" className="oe-owen-inline" />
              Loading repositories…
            </p>
          )}
          <div className="view-body">
            {repos?.length ? (
              <table className="list-table github-repositories">
                <thead>
                  <tr>
                    <th>Repository</th>
                    <th className="col-secondary">Status</th>
                    <th className="col-secondary">Automatic links</th>
                    <th>Webhook ID</th>
                  </tr>
                </thead>
                <tbody>
                  {repos.map((repository) => (
                    <tr key={repository.id}>
                      <td>
                        {canConfigure ? (
                          <button
                            type="button"
                            className="record-link"
                            onClick={() => open(repository)}
                          >
                            <span>
                              {repository.owner}/{repository.name}
                            </span>
                          </button>
                        ) : (
                          <span>
                            {repository.owner}/{repository.name}
                          </span>
                        )}
                      </td>
                      <td className="col-secondary">
                        <span className={`badge${repository.enabled ? " success" : ""}`}>
                          {repository.enabled ? "Accepting" : "Disabled"}
                        </span>
                      </td>
                      <td className="muted col-secondary">
                        {repository.autoLink ? "On" : "Off"}
                      </td>
                      <td className="muted">
                        {repository.hookId ? <code>{repository.hookId}</code> : "Any"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              repos && (
                <div className="empty-state">
                  <BookBookmark size={20} aria-hidden="true" />
                  <h2>No repositories connected</h2>
                  <p>
                    {canConfigure
                      ? "Connect a repository, then add its webhook on GitHub. Activity is recorded as signed deliveries arrive."
                      : "A workspace owner can connect repositories. Their activity is then recorded as signed deliveries arrive."}
                  </p>
                </div>
              )
            )}
          </div>
        </>
      ) : (
        <ReviewRequests actions={actions} />
      )}
      <Dialog
        ref={dialog}
        aria-label={editing ? "Edit repository" : "Connect a repository"}
        aria-busy={saving}
        onCancel={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        <RepositoryForm
          key={formRevision}
          actions={actions}
          repository={editing}
          address={address}
          busy={saving}
          onBusy={setSaving}
          onDone={(saved) => {
            dialog.current?.close();
            if (!saved) return;
            setRevision((value) => value + 1);
            // Connected from an empty list: show the repository where it now lives.
            // The button that opened the form is gone, so focus moves to the title.
            if (!editing && view.states) {
              show({ view: "repositories", repository: "", state: "" });
              title.current?.focus();
            }
          }}
        />
      </Dialog>
    </section>
  );
}

/** The member's own login. It only selects which pull requests Home counts as awaiting their review. */
function ReviewRequests({ actions }: { actions: ActionClient }) {
  const [value, setValue] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("github.login.get", {})
      .then((result) => {
        if (!cancelled) setValue(GitHubMemberLogin.parse(result).login ?? "");
      })
      .catch(() => {
        if (!cancelled) setValue("");
      });
    return () => {
      cancelled = true;
    };
  }, [actions]);
  return (
    <div className="view-body reading narrow">
      {value === null ? (
        <p className="module-status" role="status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading your GitHub login…
        </p>
      ) : (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy) return;
            setBusy(true);
            setSaved("");
            setError("");
            try {
              const next = value.trim() || null;
              const result = GitHubMemberLogin.parse(
                await actions.execute(
                  "github.login.set",
                  { login: next },
                  `github-login:${next ?? ""}:${crypto.randomUUID()}`,
                ),
              );
              setValue(result.login ?? "");
              setSaved(result.login ? "Saved." : "Cleared.");
            } catch (cause) {
              setError(errorText(cause));
            } finally {
              setBusy(false);
            }
          }}
        >
          <fieldset className="record-fields github-inline-form">
            <label>
              Your GitHub login
              <input
                value={value}
                maxLength={39}
                placeholder="octocat"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                aria-describedby="github-login-hint"
                onChange={(event) => setValue(event.target.value)}
              />
            </label>
            <button className="primary" disabled={busy}>
              Save login
            </button>
            <p className="record-caption github-inline-status" role="status">
              {saved}
            </p>
          </fieldset>
          <p id="github-login-hint" className="record-caption">
            Home counts the open pull requests that request a review from this login.
            It is not verified with GitHub and grants nothing.
          </p>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </form>
      )}
    </div>
  );
}

function RepositoryForm({
  actions,
  repository,
  address,
  busy,
  onBusy,
  onDone,
}: {
  actions: ActionClient;
  repository: Repository | null;
  address: string;
  busy: boolean;
  onBusy(busy: boolean): void;
  onDone(saved: boolean): void;
}) {
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());
  return (
    <form
      onChange={() => setRetryKey(crypto.randomUUID())}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const data = new FormData(e.currentTarget);
        const hookId = String(data.get("hookId") ?? "").trim() || null;
        const autoLink = data.get("autoLink") === "on";
        onBusy(true);
        setError("");
        try {
          GitHubResult.parse(
            repository
              ? await actions.execute(
                  "github.repository.update",
                  {
                    id: repository.id,
                    expectedVersion: repository.version,
                    enabled: data.get("enabled") === "on",
                    autoLink,
                    hookId,
                  },
                  retryKey,
                )
              : await actions.execute(
                  "github.repository.connect",
                  {
                    owner: String(data.get("owner") ?? "").trim(),
                    name: String(data.get("name") ?? "").trim(),
                    autoLink,
                    hookId,
                  },
                  retryKey,
                ),
          );
          onDone(true);
        } catch (cause) {
          setError(errorText(cause));
        } finally {
          onBusy(false);
        }
      }}
    >
      <h2>
        {repository ? `Edit ${repository.owner}/${repository.name}` : "Connect a repository"}
      </h2>
      <fieldset className="record-fields" disabled={busy}>
        {repository ? (
          <label className="checkbox-label">
            <input
              type="checkbox"
              name="enabled"
              defaultChecked={repository.enabled}
              autoFocus
            />
            Accept deliveries
          </label>
        ) : (
          <div className="record-field-pair">
            <label>
              Owner
              <input
                name="owner"
                required
                maxLength={39}
                pattern="[A-Za-z0-9][A-Za-z0-9\-]*"
                title="Letters, digits and dashes, starting with a letter or digit"
                placeholder="example-org"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                autoFocus
              />
            </label>
            <label>
              Repository
              <input
                name="name"
                required
                maxLength={100}
                pattern="(?!\.\.?$)[A-Za-z0-9._\-]+"
                title="Letters, digits, dots, dashes and underscores"
                placeholder="example-app"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          </div>
        )}
        <label className="checkbox-label">
          <input
            type="checkbox"
            name="autoLink"
            defaultChecked={repository?.autoLink ?? true}
          />
          Link tasks and tickets referenced in branches, titles and descriptions
        </label>
        <div className="github-hinted-field">
          <label>
            Webhook ID
            <input
              name="hookId"
              inputMode="numeric"
              pattern="\d{1,20}"
              defaultValue={repository?.hookId ?? ""}
              placeholder="Any webhook"
              aria-describedby="github-hook-hint"
            />
          </label>
          <small id="github-hook-hint" className="record-caption">
            Optional. The number at the end of the webhook's address on GitHub. When
            set, deliveries from any other webhook are rejected.
          </small>
        </div>
      </fieldset>
      <p>
        Add the webhook on GitHub yourself. Its payload URL is
        <code className="github-address">{address}</code>
        Use content type <code>application/json</code> and the secret the operator
        set on the server. No GitHub account is connected and nothing is posted to
        GitHub.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <button className="quiet" type="button" disabled={busy} onClick={() => onDone(false)}>
          Cancel
        </button>
        <button className="primary" disabled={busy}>
          {repository ? "Save repository" : "Connect repository"}
        </button>
      </div>
    </form>
  );
}

export const webModule = {
  manifest,
  title: "GitHub",
  icon: GithubLogo,
  description: "Pull requests, issues, releases and workflow runs linked to work.",
  component: GitHubPage,
  layout: "workspace",
  records: [{ type: "item", title: "GitHub record", component: GitHubItemRecord }],
  recordSections: [
    {
      target: { module: "projects", type: "task" },
      title: "GitHub",
      component: LinkedGitHubSection,
    },
    {
      target: { module: "support", type: "ticket" },
      title: "GitHub",
      component: LinkedGitHubSection,
    },
  ],
  home: { title: "Pull requests", component: GitHubHome },
} satisfies WebModule;
