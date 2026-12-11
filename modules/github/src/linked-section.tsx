import { useEffect, useState } from "react";
import { z } from "zod";
import { GitHubItem, GitHubItemPage, GitHubSummary } from "@owneverything/contracts";
import {
  errorText,
  type ModulePageProps,
  type RecordPageProps,
} from "@owneverything/core/web";
import {
  itemLabel,
  ItemTable,
  StateBadge,
  useLiveRevision,
  type Item,
} from "./web-shared.tsx";
import { Owen } from "@owneverything/ui";

/** How many open pull requests Home lists; the GitHub page has them all. */
const HOME_ROWS = 10;
/** A task identifier such as ONB-12 (ADR 0046). */
const identifier = /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,8}$/;
/** The Review requests view, where a member sets their own login. */
const reviewsHref = `/github?view.github=${encodeURIComponent(JSON.stringify({ view: "reviews" }))}`;

/** Shown in task and ticket panels: GitHub records linked to that record, with state. */
export function LinkedGitHubSection({
  reference,
  actions,
  records,
  recordMentions,
}: RecordPageProps) {
  const [rows, setRows] = useState<Item[] | null>(null);
  const [error, setError] = useState("");
  const live = useLiveRevision();
  const allowed = Boolean(actions?.permissions.includes("github:read"));
  const type = reference.type === "task" ? "task" : "ticket";
  const valid =
    z.uuid().safeParse(reference.id).success ||
    // ADR 0046 record links may name a task by identifier, such as ONB-12.
    (type === "task" && identifier.test(reference.id));
  const [targetId, setTargetId] = useState<string | null>(null);
  // The task's own identifier, for the hint an empty section gives. Projects' title starts with it.
  const [taskIdentifier, setTaskIdentifier] = useState("");
  const empty = rows?.length === 0;
  useEffect(() => {
    if (!empty || type !== "task" || !recordMentions?.resolve) return;
    let cancelled = false;
    void recordMentions.resolve(reference).then((found) => {
      const first = found?.title.split(" ")[0] ?? "";
      if (!cancelled) setTaskIdentifier(identifier.test(first) ? first : "");
    });
    return () => {
      cancelled = true;
    };
  }, [empty, type, reference, recordMentions]);

  useEffect(() => {
    if (!actions || !allowed || !valid) return;
    let cancelled = false;
    setError("");
    const id = z.uuid().safeParse(reference.id).success
      ? Promise.resolve(reference.id)
      : actions
          .execute("projects.task.resolve", { identifier: reference.id })
          .then((value) => z.object({ id: z.uuid() }).parse(value).id);
    void id
      .then(async (resolved) => {
        const value = await actions.execute("github.item.linked", {
          target: { type, id: resolved },
        });
        if (!cancelled) {
          setTargetId(resolved);
          setRows(z.array(GitHubItem).parse(value));
        }
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, allowed, valid, type, reference.id, records.revision, live]);

  if (!actions || !allowed || !valid) return null;
  if (error)
    return (
      <p className="form-error" role="alert">
        {error}
      </p>
    );
  if (!rows)
    return (
      <p className="record-caption" role="status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading linked GitHub records…
      </p>
    );
  if (!rows.length)
    return (
      <p className="record-caption">
        No linked pull requests or issues.{" "}
        {type === "task" ? (
          <>
            Put {taskIdentifier ? <code>{taskIdentifier}</code> : "this task's identifier"} in
            a pull request's branch, title or description to link it.
          </>
        ) : (
          <>
            Mention <code>ticket:{targetId}</code> in a pull request's title or
            description to link it.
          </>
        )}
      </p>
    );
  return (
    <div className="task-relations github-linked">
      <ul>
        {rows.map((row) => (
          <li key={row.id}>
            <button
              type="button"
              className="record-related-link"
              onClick={() => records.open({ module: "github", type: "item", id: row.id })}
            >
              <span>{itemLabel(row)}</span> <small>{row.repository}</small>{" "}
              <StateBadge item={row} />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Home: the open pull requests most recently updated, and how many of them
 * await the member. Reviewer logins map to members only by each member's own
 * setting.
 */
export function GitHubHome({ actions, records }: ModulePageProps) {
  const [data, setData] = useState<{
    summary: z.infer<typeof GitHubSummary>;
    rows: Item[];
  } | null>(null);
  const [error, setError] = useState("");
  const live = useLiveRevision();
  const allowed = Boolean(actions?.permissions.includes("github:read"));

  useEffect(() => {
    if (!actions || !allowed) return;
    let cancelled = false;
    void Promise.all([
      actions.execute("github.item.summary", {}),
      actions.execute("github.item.list", {
        kind: "pull_request",
        state: "open",
        limit: HOME_ROWS,
      }),
    ])
      .then(([summary, page]) => {
        if (cancelled) return;
        setData({
          summary: GitHubSummary.parse(summary),
          rows: GitHubItemPage.parse(page).rows,
        });
        setError("");
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, allowed, records?.revision, live]);

  if (!allowed)
    return <p className="module-empty">GitHub access is not available for this role.</p>;
  if (error)
    return (
      <p className="notice danger" role="alert">
        {error}
      </p>
    );
  if (!data)
    return (
      <p className="module-status" role="status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading GitHub…
      </p>
    );
  const { openPullRequests: open, awaitingYourReview: awaiting } = data.summary;
  return (
    <>
      <div className="tab-summary">
        <p>
          {awaiting === null ? (
            <>
              {open ? open : "No"} open {open === 1 ? "pull request" : "pull requests"}.{" "}
              <a className="text-link" href={reviewsHref}>
                Set your GitHub login
              </a>{" "}
              to see review requests.
            </>
          ) : (
            `${awaiting} ${awaiting === 1 ? "pull request awaits" : "pull requests await"} your review; ${open} open in total.`
          )}
        </p>
        <a className="button-link" href="/github">
          Open GitHub
        </a>
      </div>
      {data.rows.length > 0 && (
        <div className="table-scroll">
          <ItemTable rows={data.rows} kind="pull_request" reviewers records={records} />
        </div>
      )}
      {data.rows.length > 0 && open > data.rows.length && (
        <p className="record-caption github-table-note">
          The {data.rows.length} most recently updated are listed.
        </p>
      )}
    </>
  );
}
