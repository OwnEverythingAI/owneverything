import { useEffect, useState } from "react";
import type { z } from "zod";
import {
  TaskWorkflowConfiguration,
  TaskWorkflowState,
  type WorkflowStatusCategory,
} from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";

export type Workflow = z.infer<typeof TaskWorkflowConfiguration>;
export type StatusCategory = z.infer<typeof WorkflowStatusCategory>;

/** Mirrors the server default (ADR 0046); shown until a project's workflow loads. */
export const defaultWorkflow: Workflow = TaskWorkflowConfiguration.parse({
  statuses: [
    { key: "backlog", name: "Backlog", category: "backlog" },
    { key: "todo", name: "To do", category: "unstarted" },
    { key: "in_progress", name: "In progress", category: "started" },
    { key: "in_review", name: "In review", category: "started" },
    { key: "done", name: "Done", category: "completed" },
    { key: "cancelled", name: "Cancelled", category: "cancelled" },
  ],
  defaultStatus: "todo",
});
export const categoryNames: Record<StatusCategory, string> = {
  backlog: "Backlog",
  unstarted: "Unstarted",
  started: "Started",
  completed: "Completed",
  cancelled: "Cancelled",
};
export const priorityNames = {
  none: "No priority",
  low: "Low",
  medium: "Medium",
  high: "High",
  urgent: "Urgent",
} as const;
export const isClosed = (category: StatusCategory) =>
  category === "completed" || category === "cancelled";

/** A stored key such as `in_progress` as a sentence-case label. */
export function sentenceCase(key: string) {
  const text = key.replaceAll("_", " ").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : key;
}
/** The shared badge for a project, cycle or milestone state. */
export const stateBadge = (state: string) =>
  `badge${state === "active" ? " accent" : state === "completed" ? " success" : ""}`;
/** Who made a change, for activity and revision lists. */
export function actorName(
  actor: { kind: string; id: string },
  members: readonly { id: string; name: string }[],
) {
  if (actor.kind === "user")
    return (
      members.find((member) => member.id === actor.id)?.name ??
      "A workspace member"
    );
  return actor.kind === "agent" ? "An agent" : "The system";
}

export function statusName(workflow: Workflow, key: string) {
  return workflow.statuses.find((status) => status.key === key)?.name ?? key;
}

/** Loads a project's workflow; `null` while loading or when unavailable. */
export function useWorkflow(
  actions: ActionClient,
  projectId: string | null | undefined,
  revision = 0,
) {
  const [state, setState] = useState<{
    projectId: string;
    workflow: Workflow;
    revision: number | null;
  } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    setError("");
    void actions
      .execute("projects.workflow.get", { projectId })
      .then((result) => {
        if (cancelled) return;
        const parsed = TaskWorkflowState.parse(result);
        setState({
          projectId,
          workflow: parsed.workflow,
          revision: parsed.current?.revision ?? null,
        });
      })
      .catch((cause) => {
        if (!cancelled)
          setError(
            cause instanceof Error ? cause.message : "Unable to load the workflow",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [actions, projectId, revision]);
  const current = state && state.projectId === projectId ? state : null;
  return {
    workflow: current?.workflow ?? null,
    revision: current?.revision ?? null,
    error,
  };
}
