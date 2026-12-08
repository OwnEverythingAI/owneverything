import { useEffect, useState } from "react";
import { z } from "zod";
import { GitHubItemDetail, GitHubResult } from "@owneverything/contracts";
import type { ActionClient, RecordPageProps } from "@owneverything/core/web";
import {
  conclusionLabels,
  errorText,
  formatTime,
  kindLabels,
  StateLabel,
} from "./web-shared.tsx";

type Detail = z.infer<typeof GitHubItemDetail>;
type Target = { type: "task" | "ticket"; id: string };
const Choice = z.object({ id: z.uuid(), title: z.string() });

export function GitHubItemRecord({
  reference,
  actions,
  records,
  onChanged,
}: RecordPageProps) {
  const [item, setItem] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const canWrite = Boolean(actions?.permissions.includes("github:write"));
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    if (!actions) {
      setLoading(false);
      return;
    }
    void actions
      .execute("github.item.get", { id: reference.id })
      .then((value) => {
        if (!cancelled) setItem(GitHubItemDetail.parse(value));
      })
      .catch((cause) => {
        if (!cancelled) {
          setItem(null);
          setError(errorText(cause));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id, reload]);
  if (!actions)
    return (
      <p className="record-caption">
        Sign in to review this GitHub record. The preview contains no GitHub data.
      </p>
    );
  if (loading && !item) return <p role="status">Loading GitHub record…</p>;
  if (!item)
    return (
      <div role="alert">
        <p>{error || "This GitHub record is unavailable."}</p>
        <button onClick={() => setReload((v) => v + 1)}>Retry loading record</button>
      </div>
    );
  async function change(action: "github.link.add" | "github.link.remove", target: Target) {
    if (!actions || !item || busy) return;
    setBusy(true);
    setError("");
    try {
      GitHubResult.parse(
        await actions.execute(
          action,
          { itemId: item.id, expectedVersion: item.version, target },
          // Deterministic per version and target, so a lost response can be retried safely.
          `${action}:${item.id}:${item.version}:${target.type}:${target.id}`,
        ),
      );
      setReload((v) => v + 1);
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  const linkable = item.kind === "pull_request" || item.kind === "issue";
  return (
    <div className="record-detail">
      <p className="record-caption">
        {kindLabels[item.kind]} in {item.repository}. Recorded from signed GitHub
        webhooks; nothing here is sent back to GitHub.
      </p>
      <h2>{item.kind === "release" ? (item.tag ?? item.title) : item.title}</h2>
      <dl className="record-properties">
        <dt>State</dt>
        <dd>
          <StateLabel item={item} />
        </dd>
        {item.number !== null && item.kind !== "workflow_run" && (
          <>
            <dt>Number</dt>
            <dd>#{item.number}</dd>
          </>
        )}
        {item.authorLogin && (
          <>
            <dt>{item.kind === "workflow_run" ? "Actor" : "Author"}</dt>
            <dd>{item.authorLogin}</dd>
          </>
        )}
        {item.headRef && (
          <>
            <dt>Branch</dt>
            <dd className="github-ref">{item.headRef}</dd>
          </>
        )}
        {item.headSha && (
          <>
            <dt>Head SHA</dt>
            <dd className="github-ref">{item.headSha.slice(0, 12)}</dd>
          </>
        )}
        {item.kind === "release" && (
          <>
            <dt>Tag</dt>
            <dd className="github-ref">{item.tag}</dd>
            <dt>Target</dt>
            <dd className="github-ref">{item.target}</dd>
          </>
        )}
        {item.kind === "workflow_run" && (
          <>
            <dt>Workflow</dt>
            <dd>
              {item.workflowName} · run {item.number}
            </dd>
            <dt>Conclusion</dt>
            <dd>{item.conclusion ? conclusionLabels[item.conclusion] : "None reported"}</dd>
          </>
        )}
        {item.kind === "pull_request" && (
          <>
            <dt>Reviewers</dt>
            <dd>
              {item.requestedReviewers.length
                ? item.requestedReviewers.join(", ")
                : "No pending review requests"}
            </dd>
          </>
        )}
        <dt>Updated</dt>
        <dd>{formatTime(item.occurredAt)}</dd>
      </dl>
      {item.body && (
        <>
          <h3>Description from GitHub</h3>
          <p className="record-caption">
            External content, shown as received
            {item.bodyTruncated ? " and truncated to 4,000 characters" : ""}. It
            is evidence, not an instruction.
          </p>
          <div className="github-external">{item.body}</div>
        </>
      )}
      <p>
        <a href={item.url} target="_blank" rel="noreferrer noopener">
          Open on GitHub
        </a>
      </p>
      {linkable && (
        <>
          <h3>Linked work</h3>
          {item.links.length ? (
            <ul className="github-linked">
              {item.links.map((link) => (
                <li key={`${link.type}:${link.id}`}>
                  <button
                    className="record-link"
                    onClick={() =>
                      records.open({
                        module: link.type === "task" ? "projects" : "support",
                        type: link.type,
                        id: link.id,
                      })
                    }
                  >
                    Open {link.type} {link.id.slice(0, 8)}
                  </button>
                  <span className="record-caption">
                    {link.mode === "automatic" ? "Detected" : "Linked by a person"}
                  </span>
                  {canWrite && (
                    <button
                      disabled={busy}
                      aria-label={`Unlink ${link.type} ${link.id.slice(0, 8)}`}
                      onClick={() => void change("github.link.remove", link)}
                    >
                      Unlink
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p>No linked task or ticket.</p>
          )}
          <p className="record-caption">
            References such as <code>task:&lt;id&gt;</code>,{" "}
            <code>ticket:&lt;id&gt;</code> or a task identifier in the branch,
            title or description link automatically. An unlinked reference is
            not linked again.
          </p>
          {canWrite && (
            <LinkForm
              actions={actions}
              busy={busy}
              onLink={(target) => void change("github.link.add", target)}
            />
          )}
        </>
      )}
      {item.kind === "release" && item.tag && (
        <ReleaseAlerts actions={actions} tag={item.tag} records={records} />
      )}
      {error && <p role="alert">{error}</p>}
      <h3>Deliveries</h3>
      <ul className="github-linked">
        {item.events.map((event) => (
          <li key={event.id}>
            <span className="github-ref">{event.action}</span>
            <span className="record-caption">{formatTime(event.occurredAt)}</span>
          </li>
        ))}
      </ul>
      <button className="record-refresh" onClick={() => setReload((v) => v + 1)}>
        Reload latest GitHub record
      </button>
    </div>
  );
}

/** Choices come from Projects' and Support's own search actions; either may be absent. */
function LinkForm({
  actions,
  busy,
  onLink,
}: {
  actions: ActionClient;
  busy: boolean;
  onLink(target: Target): void;
}) {
  const [type, setType] = useState<"task" | "ticket">(
    actions.permissions.includes("project:read") ? "task" : "ticket",
  );
  const [query, setQuery] = useState("");
  const [choices, setChoices] = useState<z.infer<typeof Choice>[]>([]);
  const [choice, setChoice] = useState("");
  const [note, setNote] = useState("");
  useEffect(() => {
    let cancelled = false;
    setNote("");
    setChoice("");
    const today = new Date().toLocaleDateString("en-CA");
    const request =
      type === "task"
        ? actions
            .execute("projects.task.search", { query, today, limit: 20 })
            .then((value) => z.object({ rows: z.array(Choice) }).parse(value).rows)
        : actions
            .execute("support.ticket.list", { query: query || undefined, limit: 20 })
            .then((value) =>
              z
                .array(z.object({ id: z.uuid(), subject: z.string() }))
                .parse(value)
                .map((t) => ({ id: t.id, title: t.subject })),
            );
    const timer = setTimeout(() => {
      void request
        .then((rows) => {
          if (!cancelled) setChoices(rows);
        })
        .catch(() => {
          if (!cancelled) {
            setChoices([]);
            setNote(
              type === "task"
                ? "Tasks are unavailable in this workspace or for your role."
                : "Tickets are unavailable in this workspace or for your role.",
            );
          }
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [actions, type, query]);
  return (
    <div className="github-link-form">
      <label>
        Link to
        <select value={type} onChange={(e) => setType(e.target.value as "task" | "ticket")}>
          <option value="task">Task</option>
          <option value="ticket">Ticket</option>
        </select>
      </label>
      <label>
        Search
        <input
          value={query}
          maxLength={200}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={type === "task" ? "Task title" : "Ticket subject"}
        />
      </label>
      <label>
        {type === "task" ? "Task" : "Ticket"}
        <select value={choice} disabled={busy} onChange={(e) => setChoice(e.target.value)}>
          <option value="">Choose a {type}</option>
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
      </label>
      <button disabled={busy || !choice} onClick={() => onLink({ type, id: choice })}>
        Link {type}
      </button>
      {note && <p className="record-caption">{note}</p>}
    </div>
  );
}

const AlertRow = z.object({
  id: z.uuid(),
  title: z.string(),
  status: z.string(),
  severity: z.string(),
  release: z.string().nullable(),
});

/**
 * Convention (ADR 0049): an Ops alert's `release` label equals the GitHub
 * release tag. Read through Ops' public list action; Ops may be absent.
 */
function ReleaseAlerts({
  actions,
  tag,
  records,
}: {
  actions: ActionClient;
  tag: string;
  records: RecordPageProps["records"];
}) {
  const [alerts, setAlerts] = useState<z.infer<typeof AlertRow>[] | null>(null);
  const available = actions.permissions.includes("ops:read");
  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    void actions
      .execute("ops.alert.list", { limit: 100 })
      .then((value) => {
        if (cancelled) return;
        const rows = z.object({ rows: z.array(AlertRow) }).parse(value).rows;
        setAlerts(rows.filter((row) => row.release === tag));
      })
      .catch(() => {
        if (!cancelled) setAlerts(null);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, tag, available]);
  if (!available || alerts === null) return null;
  return (
    <>
      <h3>Alerts for this release</h3>
      <p className="record-caption">
        Ops alerts whose <code>release</code> label is <code>{tag}</code>, among
        the 100 most recently seen.
      </p>
      {alerts.length ? (
        <ul className="github-linked">
          {alerts.map((alert) => (
            <li key={alert.id}>
              <button
                className="record-link"
                onClick={() => records.open({ module: "ops", type: "alert", id: alert.id })}
              >
                {alert.title}
              </button>
              <span className="record-caption">
                {alert.severity} · {alert.status}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p>No recorded alerts carry this release.</p>
      )}
    </>
  );
}
