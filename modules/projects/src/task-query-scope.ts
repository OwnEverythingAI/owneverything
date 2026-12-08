import {
  and,
  eq,
  gte,
  inArray,
  lte,
  ilike,
  isNull,
  lt,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import {
  closedStatusCategories,
} from "@owneverything/contracts";
import type { z } from "zod";
import type { TaskQueryFilters } from "@owneverything/contracts";
import {
  ActionError,
  isManagedAgent,
  requireManagedAgentGrant,
  requireWorkspaceMember,
  type ActionContext,
} from "@owneverything/core";
import { projects, taskLabels, tasks } from "./schema.ts";
import { identifierCondition, parseIdentifier } from "./task-store.ts";
type TaskFilters = z.infer<typeof TaskQueryFilters> & {
  today: string;
  dueFrom?: string | undefined;
  dueThrough?: string | undefined;
};

export async function authorizeTaskQuery(
  input: TaskFilters,
  ctx: ActionContext,
) {
  if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
  if (input.assignment !== "any" && input.assigneeId)
    throw new ActionError(
      "INVALID_INPUT",
      "Choose an assignment preset or an assignee, not both",
    );
  if (input.assignment === "mine" && ctx.actor.kind !== "user")
    throw new ActionError(
      "FORBIDDEN",
      "My work requires a current workspace member",
    );
  if (await isManagedAgent(ctx)) {
    if (!input.projectId)
      throw new ActionError(
        "FORBIDDEN",
        "Managed agents must search one granted project",
      );
    await requireManagedAgentGrant(ctx, "project", input.projectId);
  }
}

export function taskFilterConditions(input: TaskFilters, ctx: ActionContext) {
  const query = `%${input.query.trim().replace(/[\\%_]/g, "\\$&")}%`;
  const identifier = parseIdentifier(input.query);
  return and(
    eq(tasks.organizationId, ctx.organizationId),
    input.projectId ? eq(tasks.projectId, input.projectId) : undefined,
    input.assignment === "mine"
      ? eq(tasks.assigneeId, ctx.actor.id)
      : undefined,
    input.assignment === "unassigned" ? isNull(tasks.assigneeId) : undefined,
    input.assigneeId ? eq(tasks.assigneeId, input.assigneeId) : undefined,
    input.status ? eq(tasks.status, input.status) : undefined,
    input.statusCategory
      ? eq(tasks.statusCategory, input.statusCategory)
      : undefined,
    !input.status &&
    !input.statusCategory &&
    !input.includeCompleted
      ? notInArray(tasks.statusCategory, [...closedStatusCategories])
      : undefined,
    input.priority ? eq(tasks.priority, input.priority) : undefined,
    input.cycleId ? eq(tasks.cycleId, input.cycleId) : undefined,
    input.milestoneId ? eq(tasks.milestoneId, input.milestoneId) : undefined,
    input.triageState ? eq(tasks.triageState, input.triageState) : undefined,
    input.includeTriage === false
      ? or(
          isNull(tasks.triageState),
          inArray(tasks.triageState, ["accepted", "snoozed"]),
        )
      : undefined,
    input.labelId
      ? sql`exists (select 1 from ${taskLabels} where ${taskLabels.organizationId} = ${tasks.organizationId} and ${taskLabels.taskId} = ${tasks.id} and ${taskLabels.labelId} = ${input.labelId.toLowerCase()})`
      : undefined,
    input.reference
      ? sql`${tasks.references} @> ${JSON.stringify([input.reference])}::jsonb`
      : undefined,
    input.due === "overdue" ? lt(tasks.dueDate, input.today) : undefined,
    input.due === "today" ? eq(tasks.dueDate, input.today) : undefined,
    input.due === "undated" ? isNull(tasks.dueDate) : undefined,
    input.query
      ? or(
          ilike(tasks.title, query),
          ilike(tasks.description, query),
          ilike(projects.name, query),
          identifier ? identifierCondition(ctx.organizationId, identifier) : undefined,
        )
      : undefined,
    input.dueFrom ? gte(tasks.dueDate, input.dueFrom) : undefined,
    input.dueThrough ? lte(tasks.dueDate, input.dueThrough) : undefined,
  );
}
