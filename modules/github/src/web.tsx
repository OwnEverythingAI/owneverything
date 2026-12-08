import "./github.css";
import { GithubLogo } from "@phosphor-icons/react/GithubLogo";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  GitHubItemPage,
  GitHubMemberLogin,
  GitHubRepository,
  GitHubResult,
} from "@owneverything/contracts";
import type { ActionClient, ModulePageProps, WebModule } from "@owneverything/core/web";
import { manifest } from "./index.ts";
import { GitHubItemRecord } from "./item-record.tsx";
import { GitHubHome, LinkedGitHubSection } from "./linked-section.tsx";
import {
  errorText,
  formatTime,
  itemLabel,
  kindLabels,
  stateLabels,
  StateLabel,
  type Item,
} from "./web-shared.tsx";

type Repository = z.infer<typeof GitHubRepository>;
type Filters = { repositoryId: string; kind: string; state: string };
const PAGE = 50;

function GitHubPage(props: ModulePageProps) {
  return (
    <section className="module-page github-page" aria-labelledby="github-title">
      <div className="page-heading">
        <div>
          <h1 id="github-title">GitHub</h1>
          <p>
            Pull requests, issues, releases and workflow runs recorded from signed
            webhooks, linked to tasks and tickets. Nothing is sent back to GitHub.
          </p>
        </div>
      </div>
      {props.actions ? (
        <LiveGitHub {...props} actions={props.actions} />
      ) : (
        <p>Sign in to review GitHub activity. This preview contains no GitHub data.</p>
      )}
    </section>
  );
}

function LiveGitHub({
  actions,
  records,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [filters, setFilters] = useState<Filters>({ repositoryId: "", kind: "", state: "" });
  const [repos, setRepos] = useState<Repository[]>([]);
  const [rows, setRows] = useState<Item[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<Repository | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const epoch = useRef(0);
  const canConfigure = actions.permissions.includes("github:configure");
  const query = (after?: string) => ({
    limit: PAGE,
    ...(filters.repositoryId ? { repositoryId: filters.repositoryId } : {}),
    ...(filters.kind ? { kind: filters.kind } : {}),
    ...(filters.state ? { state: filters.state } : {}),
    ...(after ? { cursor: after } : {}),
  });
  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("github.repository.list", {})
      .then((value) => {
        if (!cancelled) setRepos(z.array(GitHubRepository).parse(value));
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
      .execute("github.item.list", query())
      .then((value) => {
        if (current !== epoch.current) return;
        const page = GitHubItemPage.parse(value);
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
      const page = GitHubItemPage.parse(await actions.execute("github.item.list", query(cursor)));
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
  const select = (field: keyof Filters) => (e: { target: { value: string } }) =>
    setFilters((previous) => ({ ...previous, [field]: e.target.value }));
  return (
    <>
      <div className="module-toolbar">
        <label>
          Repository{" "}
          <select value={filters.repositoryId} onChange={select("repositoryId")}>
            <option value="">All repositories</option>
            {repos.map((r) => (
              <option key={r.id} value={r.id}>
                {r.owner}/{r.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Type{" "}
          <select value={filters.kind} onChange={select("kind")}>
            <option value="">Any type</option>
            {Object.entries(kindLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          State{" "}
          <select value={filters.state} onChange={select("state")}>
            <option value="">Any state</option>
            {Object.entries(stateLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button className="quiet" disabled={busy} onClick={() => setRevision((v) => v + 1)}>
          Refresh GitHub
        </button>
      </div>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {busy && (
        <p role="status" className="module-status">
          Loading GitHub activity…
        </p>
      )}
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Record</th>
              <th>Type</th>
              <th>State</th>
              <th>Repository</th>
              <th>Author</th>
              <th>Updated</th>
              <th>Linked</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <button
                    className="record-link"
                    disabled={!records}
                    onClick={() => records?.open({ module: "github", type: "item", id: row.id })}
                  >
                    {itemLabel(row)}
                  </button>
                </td>
                <td>{kindLabels[row.kind]}</td>
                <td>
                  <StateLabel item={row} />
                </td>
                <td className="github-ref">{row.repository}</td>
                <td>{row.authorLogin ?? "Unknown"}</td>
                <td>{formatTime(row.occurredAt)}</td>
                <td>
                  {row.kind === "pull_request" || row.kind === "issue"
                    ? row.links.length
                      ? `${row.links.length} linked`
                      : "None"
                    : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && !busy && !error && (
        <div className="empty-state">
          <GithubLogo size={20} aria-hidden />
          <h3>
            {filters.repositoryId || filters.kind || filters.state
              ? "No recorded GitHub activity matches these filters."
              : "No GitHub activity recorded yet"}
          </h3>
          <p>
            {repos.length
              ? "Pull requests, issues, releases and workflow runs appear here as signed webhook deliveries arrive."
              : "Connect a repository below. Its pull requests, issues, releases and workflow runs appear here as signed webhook deliveries arrive."}
          </p>
        </div>
      )}
      {cursor && (
        <div className="module-section-footer">
          <button disabled={busy} onClick={() => void more()}>
            More GitHub activity
          </button>
        </div>
      )}
      <section className="module-section" aria-labelledby="github-repositories-title">
      <div className="module-section-heading">
        <div>
          <h2 id="github-repositories-title">Repositories</h2>
          <p>
            A connected repository accepts deliveries signed with the webhook secret
            the operator set in server configuration. Connecting a repository here
            does not create the webhook on GitHub.
          </p>
        </div>
        {canConfigure && (
          <button
            onClick={() => {
              setEditing(null);
              dialog.current?.showModal();
            }}
          >
            Connect a repository
          </button>
        )}
      </div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Repository</th>
              <th>Accepting</th>
              <th>Automatic links</th>
              <th>Hook ID</th>
              {canConfigure && <th>Settings</th>}
            </tr>
          </thead>
          <tbody>
            {repos.map((r) => (
              <tr key={r.id}>
                <td className="github-ref">
                  {r.owner}/{r.name}
                </td>
                <td>{r.enabled ? "Yes" : "Disabled"}</td>
                <td>{r.autoLink ? "On" : "Off"}</td>
                <td>{r.hookId ?? "Any"}</td>
                {canConfigure && (
                  <td>
                    <button
                      onClick={() => {
                        setEditing(r);
                        dialog.current?.showModal();
                      }}
                    >
                      Edit {r.owner}/{r.name}
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!repos.length && <p className="module-empty">No repositories connected yet.</p>}
      </section>
      <LoginSetting actions={actions} onSaved={() => setRevision((v) => v + 1)} />
      <Dialog
        ref={dialog}
        aria-label={editing ? "Edit repository" : "Connect a repository"}
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
      >
        <RepositoryForm
          key={editing ? `${editing.id}:${editing.version}` : "new"}
          actions={actions}
          repository={editing}
          onDone={(saved) => {
            dialog.current?.close();
            if (saved) setRevision((v) => v + 1);
          }}
        />
      </Dialog>
    </>
  );
}

/** The member's own login; it only filters their Home review count. */
function LoginSetting({ actions, onSaved }: { actions: ActionClient; onSaved(): void }) {
  const [login, setLogin] = useState<string | null | undefined>(undefined);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("github.login.get", {})
      .then((result) => {
        if (cancelled) return;
        const parsed = GitHubMemberLogin.parse(result);
        setLogin(parsed.login);
        setValue(parsed.login ?? "");
      })
      .catch(() => {
        if (!cancelled) setLogin(null);
      });
    return () => {
      cancelled = true;
    };
  }, [actions]);
  if (login === undefined) return null;
  return (
    <section className="module-section" aria-labelledby="github-login-title">
      <div className="module-section-heading">
        <div>
          <h2 id="github-login-title">Review requests</h2>
          <p>
            Used only to count pull requests that request your review. It is not
            verified with GitHub and grants nothing.
          </p>
        </div>
      </div>
    <form
      className="github-link-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setMessage("");
        try {
          const next = value.trim() || null;
          const saved = GitHubMemberLogin.parse(
            await actions.execute("github.login.set", { login: next }, `github-login:${next ?? ""}:${crypto.randomUUID()}`),
          );
          setLogin(saved.login);
          setMessage(saved.login ? "Saved." : "Cleared.");
          onSaved();
        } catch (cause) {
          setMessage(errorText(cause));
        } finally {
          setBusy(false);
        }
      }}
    >
      <label>
        Your GitHub login
        <input
          value={value}
          maxLength={39}
          placeholder="octocat"
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      <button disabled={busy}>Save login</button>
      {message && (
        <p role="status" className="record-caption">
          {message}
        </p>
      )}
    </form>
    </section>
  );
}

function RepositoryForm({
  actions,
  repository,
  onDone,
}: {
  actions: ActionClient;
  repository: Repository | null;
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
        const hookId = String(data.get("hookId") ?? "").trim() || null;
        const autoLink = data.get("autoLink") === "on";
        setBusy(true);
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
          setBusy(false);
        }
      }}
    >
      <h2>
        {repository ? `Edit ${repository.owner}/${repository.name}` : "Connect a repository"}
      </h2>
      <fieldset className="record-fields" disabled={busy}>
        {!repository && (
          <>
            <label>
              Owner
              <input name="owner" required maxLength={39} placeholder="example-org" />
            </label>
            <label>
              Repository
              <input name="name" required maxLength={100} placeholder="example-app" />
            </label>
          </>
        )}
        {repository && (
          <label>
            <input type="checkbox" name="enabled" defaultChecked={repository.enabled} /> Accept
            deliveries
          </label>
        )}
        <label>
          <input
            type="checkbox"
            name="autoLink"
            defaultChecked={repository?.autoLink ?? true}
          />{" "}
          Link tasks and tickets referenced in branches, titles and descriptions
        </label>
        <label>
          Webhook ID (optional)
          <input
            name="hookId"
            inputMode="numeric"
            pattern="\d{1,20}"
            defaultValue={repository?.hookId ?? ""}
            placeholder="Any hook"
          />
        </label>
      </fieldset>
      <p>
        Create the webhook on GitHub yourself, with content type{" "}
        <code>application/json</code>, the operator's secret and the URL{" "}
        <code>/api/github/events</code>. No GitHub account is connected and nothing
        is posted to GitHub.
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="record-form-actions">
        <button className="primary" disabled={busy}>
          {repository ? "Save repository" : "Connect repository"}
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
  title: "GitHub",
  icon: GithubLogo,
  description: "Pull requests, issues, releases and workflow runs linked to work.",
  component: GitHubPage,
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
