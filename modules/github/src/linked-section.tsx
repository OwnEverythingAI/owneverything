import { useEffect, useState } from "react";
import { z } from "zod";
import { GitHubItem, GitHubSummary } from "@owneverything/contracts";
import type { ModulePageProps, RecordPageProps } from "@owneverything/core/web";
import { errorText, itemLabel, StateLabel, type Item } from "./web-shared.tsx";

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";

/** Shown in task and ticket panels: GitHub records linked to that record, with state. */
export function LinkedGitHubSection({ reference, actions, records }: RecordPageProps) {
  const [rows, setRows] = useState<Item[] | null>(null);
  const [error, setError] = useState("");
  const [liveRevision, setLiveRevision] = useState(0);
  const allowed = Boolean(actions?.permissions.includes("github:read"));
  const type = reference.type === "task" ? "task" : "ticket";
  const valid =
    z.uuid().safeParse(reference.id).success ||
    // ADR 0046 record links may name a task by identifier, such as ONB-12.
    (type === "task" && /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,8}$/.test(reference.id));
  const [targetId, setTargetId] = useState<string | null>(null);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "github") {
        setLiveRevision((value) => value + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);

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
  }, [actions, allowed, valid, type, reference.id, records.revision, liveRevision]);

  if (!actions || !allowed || !valid) return null;
  if (error) return <p role="alert">{error}</p>;
  if (!rows) return <p role="status">Loading linked GitHub records…</p>;
  if (!rows.length)
    return (
      <p className="record-caption">
        No linked pull requests or issues. Mention <code>{type}:{targetId}</code>{" "}
        in a pull request to link it.
      </p>
    );
  return (
    <ul className="github-linked github-linked-pills">
      {rows.map((row) => (
        <li key={row.id} className="github-linked-pill">
          <button
            type="button"
            className="record-link github-pill-title"
            onClick={() => records.open({ module: "github", type: "item", id: row.id })}
          >
            {itemLabel(row)}
          </button>
          <span className="github-pill-meta">
            <span className="github-ref">{row.repository}</span>
            <span className="github-state-pill" data-state={row.state} data-draft={row.draft ? "true" : undefined}>
              <StateLabel item={row} />
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Counts of stored records only; reviewer logins map to members only by each member's own setting. */
export function GitHubHome({ actions, records }: ModulePageProps) {
  const [summary, setSummary] = useState<z.infer<typeof GitHubSummary> | null>(null);
  const [error, setError] = useState("");
  const [liveRevision, setLiveRevision] = useState(0);
  const allowed = Boolean(actions?.permissions.includes("github:read"));

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "github") {
        setLiveRevision((value) => value + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);

  useEffect(() => {
    if (!actions || !allowed) return;
    let cancelled = false;
    void actions
      .execute("github.item.summary", {})
      .then((value) => {
        if (!cancelled) setSummary(GitHubSummary.parse(value));
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, allowed, records?.revision, liveRevision]);

  if (!allowed)
    return <p className="record-caption">GitHub access is not available for this role.</p>;
  if (error) return <p role="alert">{error}</p>;
  if (!summary) return <p role="status">Loading GitHub…</p>;
  return (
    <div>
      <p>
        {summary.awaitingYourReview === null
          ? `${summary.openPullRequests} open ${summary.openPullRequests === 1 ? "pull request" : "pull requests"}. Set your GitHub login to see review requests.`
          : `${summary.awaitingYourReview} ${summary.awaitingYourReview === 1 ? "pull request awaits" : "pull requests await"} your review; ${summary.openPullRequests} open in total.`}
      </p>
      <a href="/github">Review GitHub activity</a>
    </div>
  );
}
