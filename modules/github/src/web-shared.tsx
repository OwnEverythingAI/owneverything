import { GitPullRequest } from "@phosphor-icons/react/GitPullRequest";
import { PlayCircle } from "@phosphor-icons/react/PlayCircle";
import { Tag } from "@phosphor-icons/react/Tag";
import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { useEffect, useState } from "react";
import type { z } from "zod";
import type { GitHubItem } from "@owneverything/contracts";
import { formatDateTime, type RecordNavigation } from "@owneverything/core/web";

export type Item = z.infer<typeof GitHubItem>;

export const kindLabels: Record<string, string> = {
  pull_request: "Pull request",
  issue: "Issue",
  release: "Release",
  workflow_run: "Workflow run",
};
/** One icon per kind: the sidebar's views and the mixed list use the same ones. */
export const kindIcons = {
  pull_request: GitPullRequest,
  issue: WarningCircle,
  release: Tag,
  workflow_run: PlayCircle,
};
export const stateLabels: Record<string, string> = {
  open: "Open",
  closed: "Closed",
  merged: "Merged",
  published: "Published",
  completed: "Completed",
};
const conclusionLabels: Record<string, string> = {
  success: "Succeeded",
  failure: "Failed",
  neutral: "Neutral",
  cancelled: "Cancelled",
  skipped: "Skipped",
  timed_out: "Timed out",
  action_required: "Action required",
  stale: "Stale",
  startup_failure: "Startup failure",
};
const failedConclusions = ["failure", "timed_out", "startup_failure"];

/** `#7` for pull requests and issues, the tag for releases, the run number for workflows. */
export function itemLabel(item: Item) {
  if (item.kind === "release") return item.tag ?? item.title;
  if (item.kind === "workflow_run") return `${item.workflowName} #${item.number}`;
  return `#${item.number} ${item.title}`;
}

/** A moment in the viewer's time zone. */
export function Moment({ value }: { value: string }) {
  return <time dateTime={value}>{formatDateTime(value)}</time>;
}

/** The state as a word. Tone marks open, merged and how a workflow run ended. */
export function StateBadge({ item }: { item: Item }) {
  const run = item.kind === "workflow_run";
  const draft = item.kind === "pull_request" && item.draft && item.state === "open";
  const text = run
    ? item.conclusion
      ? conclusionLabels[item.conclusion]
      : "Completed"
    : draft
      ? "Draft"
      : stateLabels[item.state];
  const tone = run
    ? item.conclusion === "success"
      ? " success"
      : failedConclusions.includes(item.conclusion ?? "")
        ? " danger"
        : item.conclusion === "action_required"
          ? " warn"
          : ""
    : draft
      ? ""
      : item.state === "open"
        ? " success"
        : item.state === "merged"
          ? " accent"
          : "";
  return <span className={`badge${tone}`}>{text}</span>;
}

/** The kind as a named icon, where a list mixes kinds. */
function KindIcon({ kind }: { kind: Item["kind"] }) {
  const Icon = kindIcons[kind];
  const label = kindLabels[kind] ?? "";
  // `alt` is the tooltip; the label names the icon inside the row's button.
  return <Icon size={14} role="img" aria-label={label} alt={label} />;
}

/** `2 tasks, 1 ticket`, or nothing when the item has no links. */
function linkedWork(links: Item["links"]) {
  const tasks = links.filter((link) => link.type === "task").length;
  const tickets = links.length - tasks;
  return [
    tasks && `${tasks} ${tasks === 1 ? "task" : "tasks"}`,
    tickets && `${tickets} ${tickets === 1 ? "ticket" : "tickets"}`,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * Recorded items as a list table. `kind` names the one kind a list holds: it
 * titles the first column and drops the columns that would not vary. A mixed
 * list marks each row's kind with its icon. Home asks for `reviewers` in place
 * of linked work.
 */
export function ItemTable({
  rows,
  kind,
  reviewers = false,
  records,
}: {
  rows: readonly Item[];
  kind?: string | undefined;
  reviewers?: boolean;
  records: RecordNavigation | undefined;
}) {
  // A release is always published; releases and workflow runs are never linked.
  const stateful = kind !== "release";
  const linkable = !reviewers && kind !== "release" && kind !== "workflow_run";
  return (
    <table className="list-table github-items">
      <thead>
        <tr>
          <th>{kind ? kindLabels[kind] : "Title"}</th>
          {stateful && <th className="col-secondary">State</th>}
          <th className="col-optional">Repository</th>
          <th className="col-optional">{kind === "workflow_run" ? "Actor" : "Author"}</th>
          {reviewers && <th className="col-optional">Reviewers</th>}
          {linkable && <th className="col-optional">Linked</th>}
          <th>Updated</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id}>
            <td>
              <button
                type="button"
                className="record-link"
                disabled={!records}
                onClick={() => records?.open({ module: "github", type: "item", id: row.id })}
              >
                {!kind && <KindIcon kind={row.kind} />}
                <span>{itemLabel(row)}</span>
              </button>
            </td>
            {stateful && (
              <td className="col-secondary">
                <StateBadge item={row} />
              </td>
            )}
            <td className="muted col-optional github-repository">{row.repository}</td>
            <td className="muted col-optional github-login">{row.authorLogin ?? "Unknown"}</td>
            {reviewers && (
              <td className="muted col-optional github-reviewers">
                {row.requestedReviewers.join(", ")}
              </td>
            )}
            {linkable && <td className="muted col-optional">{linkedWork(row.links)}</td>}
            <td>
              <Moment value={row.occurredAt} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Counts the GitHub changes the host's live sync announces, so a view can reload on each. */
export function useLiveRevision() {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "github") setRevision((value) => value + 1);
    };
    window.addEventListener("owneverything:invalidation", onInvalidation);
    return () => {
      window.removeEventListener("owneverything:invalidation", onInvalidation);
    };
  }, []);
  return revision;
}
