import {
  and,
  eq,
  gt,
  ilike,
  isNull,
  or,
  sql,
  getTableColumns,
} from "drizzle-orm";
import { ProjectSearchResult, SearchProjects } from "@owneverything/contracts";
import {
  ActionError,
  companies,
  requireWorkspaceMember,
  workspaceMemberNames,
  type ServerPlugin,
} from "@owneverything/core";
import { projects, tasks } from "./schema.ts";

export function installProjectQuery({
  actions,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("projects", {
    name: "projects.project.search",
    description:
      "Search a paginated project portfolio with current task counts, overdue work and next due date. Supply the viewer's local today. Related names require their read permission; broad managed-agent browsing is unavailable.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: SearchProjects,
    output: ProjectSearchResult,
    authorize: async (input, ctx) => {
      if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
      if (ctx.actor.kind === "agent")
        throw new ActionError(
          "FORBIDDEN",
          "Agents cannot browse the project portfolio",
        );
      if (input.ownership === "mine" && ctx.actor.kind !== "user")
        throw new ActionError(
          "FORBIDDEN",
          "My projects requires current human membership",
        );
    },
    handler: async (input, ctx) => {
      const customer = ctx.permissions.includes("customer:read");
      const match = `%${input.query.trim().replace(/[\\%_]/g, "\\$&")}%`;
      const taskScope = sql`${tasks.organizationId} = ${projects.organizationId} and ${tasks.projectId} = ${projects.id}`;
      const open = sql`${tasks.statusCategory} not in ('completed', 'cancelled')`;
      const overdue = sql`${taskScope} and ${open} and ${tasks.dueDate} < ${input.today}`;
      const {
        onboarding: _snapshot,
        nextTaskNumber: _next,
        doneCategories: _done,
        ...columns
      } = getTableColumns(projects);
      const rows = await ctx.tx
        .select({
          ...columns,
          companyName: customer ? companies.name : sql<string | null>`null`,
          totalTasks:
            sql<number>`(select count(*) from ${tasks} where ${taskScope})`.mapWith(
              Number,
            ),
          completedTasks:
            sql<number>`(select count(*) from ${tasks} where ${taskScope} and ${tasks.statusCategory} = any(${projects.doneCategories}))`.mapWith(
              Number,
            ),
          overdueTasks:
            sql<number>`(select count(*) from ${tasks} where ${overdue})`.mapWith(
              Number,
            ),
          nextDueDate: sql<
            string | null
          >`(select min(${tasks.dueDate}) from ${tasks} where ${taskScope} and ${open})`,
        })
        .from(projects)
        .leftJoin(
          companies,
          and(
            eq(companies.organizationId, projects.organizationId),
            eq(companies.id, projects.companyId),
          ),
        )
        .where(
          and(
            eq(projects.organizationId, ctx.organizationId),
            input.after ? gt(projects.id, input.after) : undefined,
            input.status ? eq(projects.status, input.status) : undefined,
            input.ownership === "mine"
              ? eq(projects.ownerId, ctx.actor.id)
              : input.ownership === "unassigned"
                ? isNull(projects.ownerId)
                : undefined,
            input.companyId
              ? eq(projects.companyId, input.companyId)
              : undefined,
            input.overdueOnly
              ? sql`exists (select 1 from ${tasks} where ${overdue})`
              : undefined,
            input.query.trim()
              ? or(
                  ilike(projects.name, match),
                  eq(projects.key, input.query.trim().toUpperCase()),
                  ilike(projects.description, match),
                  customer ? ilike(companies.name, match) : undefined,
                )
              : undefined,
          ),
        )
        .orderBy(projects.id)
        .limit(input.limit + 1);
      const selected = rows.slice(0, input.limit);
      const names = ctx.permissions.includes("member:read")
        ? await workspaceMemberNames(
            ctx.tx,
            ctx.organizationId,
            selected.flatMap((row) => (row.ownerId ? [row.ownerId] : [])),
          )
        : [];
      const byId = new Map(names.map((person) => [person.id, person.name]));
      return ProjectSearchResult.parse({
        rows: selected.map((row) => ({
          ...row,
          ownerName: row.ownerId ? (byId.get(row.ownerId) ?? null) : null,
        })),
        nextCursor: rows.length > input.limit ? selected.at(-1)!.id : null,
      });
    },
  });
}
