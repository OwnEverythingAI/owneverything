import type { z } from "zod";
import type { GitHubItem } from "@owneverything/contracts";

export type Item = z.infer<typeof GitHubItem>;

export const kindLabels: Record<string, string> = {
  pull_request: "Pull request",
  issue: "Issue",
  release: "Release",
  workflow_run: "Workflow run",
};
export const stateLabels: Record<string, string> = {
  open: "Open",
  closed: "Closed",
  merged: "Merged",
  published: "Published",
  completed: "Completed",
};
export const conclusionLabels: Record<string, string> = {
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
export const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);
export const formatTime = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

/** `#7` for pull requests and issues, the tag for releases, the run number for workflows. */
export function itemLabel(item: Item) {
  if (item.kind === "release") return item.tag ?? item.title;
  if (item.kind === "workflow_run") return `${item.workflowName} #${item.number}`;
  return `#${item.number} ${item.title}`;
}

export function StateLabel({ item }: { item: Item }) {
  const text =
    item.kind === "workflow_run"
      ? item.conclusion
        ? conclusionLabels[item.conclusion]
        : "Completed"
      : item.kind === "pull_request" && item.draft && item.state === "open"
        ? "Draft"
        : stateLabels[item.state];
  return (
    <span
      className="github-state"
      data-state={item.state}
      {...(item.conclusion ? { "data-conclusion": item.conclusion } : {})}
    >
      {text}
    </span>
  );
}
