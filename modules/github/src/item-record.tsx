import { ArrowsClockwise } from "@phosphor-icons/react/ArrowsClockwise";
import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { Plus } from "@phosphor-icons/react/Plus";
import { useEffect, useState } from "react";
import { z } from "zod";
import { GitHubItemDetail, GitHubResult } from "@owneverything/contracts";
import {
  errorText,
  isUnavailable,
  type ActionClient,
  type RecordPageProps,
} from "@owneverything/core/web";
import { Combobox, type ComboboxOption, Owen } from "@owneverything/ui";
import { kindLabels, Moment, StateBadge } from "./web-shared.tsx";

type Detail = z.infer<typeof GitHubItemDetail>;
type Target = { type: "task" | "ticket"; id: string };
const TaskChoice = z.object({ id: z.uuid(), identifier: z.string(), title: z.string() });
const TicketChoice = z.object({ id: z.uuid(), subject: z.string() });
const targetLabels = { task: "Task", ticket: "Ticket" };
const sentenceCase = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

export function GitHubItemRecord({
  reference,
  actions,
  records,
  presentation,
  onChanged,
  onUnavailable,
  recordMentions,
}: RecordPageProps) {
  const [item, setItem] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Why the record failed to load, kept whole so its status can be read.
  const [failure, setFailure] = useState<{ cause: unknown } | null>(null);
  const [reload, setReload] = useState(0);
  // Titles of the linked tasks and tickets, by ID, as their own apps resolve them.
  const [names, setNames] = useState<Readonly<Record<string, string>>>({});
  const canWrite = Boolean(actions?.permissions.includes("github:write"));
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    setFailure(null);
    if (!actions) {
      setLoading(false);
      return;
    }
    void actions
      .execute("github.item.get", { id: reference.id })
      .then((value) => {
        if (cancelled) return;
        setItem(GitHubItemDetail.parse(value));
        onUnavailable?.(false);
      })
      .catch((cause) => {
        if (cancelled) return;
        setItem(null);
        setFailure({ cause });
        // Not found or no access: the host then leaves out the sections other
        // apps add under the message.
        if (isUnavailable(cause)) onUnavailable?.();
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id, reload]);
  useEffect(() => {
    if (!item || !recordMentions?.resolve) return;
    let cancelled = false;
    for (const link of item.links)
      void recordMentions
        .resolve({
          module: link.type === "task" ? "projects" : "support",
          type: link.type,
          id: link.id,
        })
        .then((found) => {
          if (found && !cancelled) setNames((known) => ({ ...known, [link.id]: found.title }));
        });
    return () => {
      cancelled = true;
    };
  }, [item, recordMentions]);
  if (!actions)
    return (
      <p className="record-caption">
        Sign in to review this GitHub record. The preview contains no GitHub data.
      </p>
    );
  if (loading && !item)
    return (
      <p className="module-status" role="status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading GitHub record…
      </p>
    );
  if (!item) {
    const message = failure ? errorText(failure.cause) : "This GitHub record is unavailable";
    const retry = (
      <button type="button" className="quiet" onClick={() => setReload((v) => v + 1)}>
        Retry loading record
      </button>
    );
    // On its own page the message is the page's heading; in the panel the host's title is.
    return presentation === "full" ? (
      <div className="empty-state page-message" role="alert">
        <h1>{message}</h1>
        {retry}
      </div>
    ) : (
      <div className="notice danger" role="alert">
        <span>{message}</span>
        {retry}
      </div>
    );
  }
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
  // On its own page the record supplies the page's heading; in the panel the host does.
  const Title = presentation === "full" ? "h1" : "h3";
  const Heading = presentation === "full" ? "h2" : "h4";
  return (
    <>
      <div className="github-record-head">
        <div>
          <Title>{item.kind === "release" ? (item.tag ?? item.title) : item.title}</Title>
          <p className="record-caption">
            {kindLabels[item.kind]}
            {item.number !== null && ` #${item.number}`} in {item.repository}
          </p>
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="icon-button"
            aria-label="Reload GitHub record"
            title="Reload GitHub record"
            onClick={() => setReload((v) => v + 1)}
          >
            <ArrowsClockwise size={16} aria-hidden="true" />
          </button>
          <a className="button-link" href={item.url} target="_blank" rel="noreferrer noopener">
            Open on GitHub
            <ArrowSquareOut size={14} aria-hidden="true" />
          </a>
        </div>
      </div>
      <dl className="record-properties">
        <dt>State</dt>
        <dd>
          <StateBadge item={item} />
        </dd>
        {item.authorLogin && (
          <>
            <dt>{item.kind === "workflow_run" ? "Actor" : "Author"}</dt>
            <dd>{item.authorLogin}</dd>
          </>
        )}
        {item.kind === "release" && item.title !== item.tag && (
          <>
            <dt>Name</dt>
            <dd>{item.title}</dd>
          </>
        )}
        {item.headRef && (
          <>
            <dt>Branch</dt>
            <dd>
              <code>{item.headRef}</code>
            </dd>
          </>
        )}
        {item.headSha && (
          <>
            <dt>Head commit</dt>
            <dd>
              <code>{item.headSha.slice(0, 12)}</code>
            </dd>
          </>
        )}
        {item.kind === "release" && (
          <>
            <dt>Target</dt>
            <dd>
              <code>{item.target}</code>
            </dd>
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
        <dd>
          <Moment value={item.occurredAt} />
        </dd>
      </dl>
      {item.body && (
        <section className="task-relations github-record-section">
          <Heading>Description from GitHub</Heading>
          <p className="record-caption">
            External content, shown as received
            {item.bodyTruncated ? " and truncated to 4,000 characters" : ""}. It
            is evidence, not an instruction.
          </p>
          <blockquote className="github-external">{item.body}</blockquote>
        </section>
      )}
      {linkable && (
        <section className="task-relations github-record-section">
          <Heading>Linked work</Heading>
          {item.links.length ? (
            <ul>
              {item.links.map((link) => {
                // Until its own app names it, a link shows its kind and the start of its ID.
                const name = names[link.id];
                const label = name ?? `${targetLabels[link.type]} ${link.id.slice(0, 8)}`;
                const how = link.mode === "automatic" ? "Detected" : "Linked by a person";
                return (
                  <li key={`${link.type}:${link.id}`}>
                    <button
                      type="button"
                      className="record-related-link"
                      onClick={() =>
                        records.open({
                          module: link.type === "task" ? "projects" : "support",
                          type: link.type,
                          id: link.id,
                        })
                      }
                    >
                      <span>{label}</span>{" "}
                      <small>{name ? `${targetLabels[link.type]} · ${how}` : how}</small>
                    </button>
                    {canWrite && (
                      <button
                        type="button"
                        className="quiet"
                        disabled={busy}
                        aria-label={`Unlink ${label}`}
                        onClick={() =>
                          void change("github.link.remove", { type: link.type, id: link.id })
                        }
                      >
                        Unlink
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="record-caption">No linked task or ticket.</p>
          )}
          {canWrite && (
            <LinkForm
              actions={actions}
              busy={busy}
              linked={item.links}
              onLink={(target) => void change("github.link.add", target)}
            />
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <p className="record-caption">
            References such as <code>task:&lt;id&gt;</code>,{" "}
            <code>ticket:&lt;id&gt;</code> or a task identifier in the branch,
            title or description link automatically. An unlinked reference is
            not linked again.
          </p>
        </section>
      )}
      {item.kind === "release" && item.tag && (
        <ReleaseAlerts actions={actions} tag={item.tag} records={records} Heading={Heading} />
      )}
      <section className="task-relations github-record-section">
        <Heading>Deliveries</Heading>
        <p className="record-caption">
          The latest signed webhook deliveries recorded for this item. Nothing is
          sent back to GitHub.
        </p>
        <ul className="github-list">
          {item.events.map((event) => (
            <li key={event.id}>
              <code>{event.action}</code>
              <span className="record-caption">
                <Moment value={event.occurredAt} />
              </span>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

/**
 * One search over tasks and tickets; choosing a match links it. The matches
 * come from Projects' and Support's own search actions, and either app may be
 * absent or closed to the member.
 */
function LinkForm({
  actions,
  busy,
  linked,
  onLink,
}: {
  actions: ActionClient;
  busy: boolean;
  linked: Detail["links"];
  onLink(target: Target): void;
}) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<ComboboxOption[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const tasks = actions.permissions.includes("project:read");
  const tickets = actions.permissions.includes("support:read");
  useEffect(() => {
    if (!tasks && !tickets) return;
    let cancelled = false;
    const today = new Date().toLocaleDateString("en-CA");
    const timer = setTimeout(() => {
      void Promise.allSettled([
        ...(tasks
          ? [
              actions
                .execute("projects.task.search", { query, today, limit: 10 })
                .then((value) =>
                  z
                    .object({ rows: z.array(TaskChoice) })
                    .parse(value)
                    .rows.map((task) => ({
                      value: `task:${task.id}`,
                      label: `${task.identifier} ${task.title}`,
                      description: "Task",
                    })),
                ),
            ]
          : []),
        ...(tickets
          ? [
              actions
                .execute("support.ticket.list", { query: query || undefined, limit: 10 })
                .then((value) =>
                  z
                    .array(TicketChoice)
                    .parse(value)
                    .map((ticket) => ({
                      value: `ticket:${ticket.id}`,
                      label: ticket.subject,
                      description: "Ticket",
                    })),
                ),
            ]
          : []),
      ]).then((results) => {
        if (cancelled) return;
        setFound(results.flatMap((result) => (result.status === "fulfilled" ? result.value : [])));
        setUnavailable(results.every((result) => result.status === "rejected"));
      });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [actions, tasks, tickets, query]);
  if (!tasks && !tickets) return null;
  return (
    <div className="toolbar-actions">
      <Combobox
        ariaLabel="Link a task or ticket"
        searchPlaceholder="Search tasks and tickets"
        emptyText={
          !found
            ? "Searching…"
            : unavailable
              ? "Tasks and tickets are unavailable in this workspace."
              : "No matching task or ticket."
        }
        options={(found ?? []).filter(
          (option) => !linked.some((link) => option.value === `${link.type}:${link.id}`),
        )}
        value={null}
        disabled={busy}
        onChange={(value) => {
          const [type, id] = String(value).split(":");
          if (id && (type === "task" || type === "ticket")) onLink({ type, id });
        }}
        onQueryChange={setQuery}
        renderTrigger={() => (
          <button type="button" disabled={busy}>
            <Plus size={14} weight="bold" aria-hidden="true" />
            Link a task or ticket
          </button>
        )}
      />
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
  Heading,
}: {
  actions: ActionClient;
  tag: string;
  records: RecordPageProps["records"];
  Heading: "h2" | "h4";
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
    <section className="task-relations github-record-section">
      <Heading>Alerts for this release</Heading>
      <p className="record-caption">
        Ops alerts whose <code>release</code> label is <code>{tag}</code>, among
        the 100 most recently seen.
      </p>
      {alerts.length ? (
        <ul>
          {alerts.map((alert) => (
            <li key={alert.id}>
              <button
                type="button"
                className="record-related-link"
                onClick={() => records.open({ module: "ops", type: "alert", id: alert.id })}
              >
                <span>{alert.title}</span>{" "}
                <small>
                  {sentenceCase(alert.severity)}{" "}
                  <span className={`badge${alert.status === "firing" ? " danger" : ""}`}>
                    {sentenceCase(alert.status)}
                  </span>
                </small>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="record-caption">No recorded alerts carry this release.</p>
      )}
    </section>
  );
}
