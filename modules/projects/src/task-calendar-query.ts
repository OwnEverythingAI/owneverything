import { and, eq, sql } from "drizzle-orm";
import {
  TaskCalendarQuery,
  TaskCalendarResult,
} from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";
import { projects, tasks } from "./schema.ts";
import {
  authorizeTaskQuery,
  taskFilterConditions,
} from "./task-query-scope.ts";

export function installTaskCalendar({
  actions,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("projects", {
    name: "projects.task.calendar",
    description:
      "Count all matching tasks per due date over at most 62 days. Uses the same current access and filters as task search; counts are not limited to a loaded page. Undated tasks are excluded.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    input: TaskCalendarQuery,
    output: TaskCalendarResult,
    authorize: authorizeTaskQuery,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select({
          date: tasks.dueDate,
          count: sql<number>`count(*)`.mapWith(Number),
          completed:
            sql<number>`sum(case when ${tasks.statusCategory} = any(${projects.doneCategories}) then 1 else 0 end)`.mapWith(
              Number,
            ),
        })
        .from(tasks)
        .innerJoin(
          projects,
          and(
            eq(projects.organizationId, tasks.organizationId),
            eq(projects.id, tasks.projectId),
          ),
        )
        .where(
          taskFilterConditions(
            { ...input, dueFrom: input.from, dueThrough: input.through },
            ctx,
          ),
        )
        .groupBy(tasks.dueDate)
        .orderBy(tasks.dueDate);
      return TaskCalendarResult.parse({ days: rows });
    },
  });
}
