import { randomUUID } from "node:crypto";
import { and, eq, gt, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  DeleteTaskView,
  ListRecords,
  SearchTasks,
  TaskSavedView,
  TaskSearchResult,
  TaskViewFields,
  UpdateTaskView,
} from "@owneverything/contracts";
import {
  ActionError,
  requireWorkspaceMember,
  workspaceMemberNames,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import {
  authorizeTaskQuery,
  taskFilterConditions,
} from "./task-query-scope.ts";
import {
  projectCycles,
  projectMilestones,
  projects,
  tasks,
  taskViews,
} from "./schema.ts";
import {
  hydrateTasks,
  priorityRank,
  projectJoin,
  taskColumns,
} from "./task-store.ts";
import { projectWorkflows } from "./workflow.ts";

export function installTaskQueries({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("projects", {
    name: "projects.task.search",
    description:
      "Search authorized tasks across projects. Sort by due date (undated last), priority (urgent first) or number (newest first), then ID. Status or status category overrides includeCompleted. Query also matches identifiers such as ONB-12. Supply the viewer's local today date. Reuse nextCursor only with unchanged filters and sort.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    // A member's AI client starts most work here (ADR 0076).
    agent: { alwaysLoad: true },
    input: SearchTasks,
    output: TaskSearchResult,
    authorize: authorizeTaskQuery,
    handler: async (input, ctx) => {
      const cursor = input.cursor;
      if (cursor && input.sort !== "due" && cursor.rank === undefined)
        throw new ActionError(
          "INVALID_INPUT",
          "This cursor belongs to a different sort order",
        );
      const ranked: SQL =
        input.sort === "priority" ? priorityRank : sql`${tasks.number}`;
      const after = !cursor
        ? undefined
        : input.sort === "due"
          ? cursor.dueDate === null
            ? and(isNull(tasks.dueDate), gt(tasks.id, cursor.id))
            : or(
                gt(tasks.dueDate, cursor.dueDate),
                isNull(tasks.dueDate),
                and(eq(tasks.dueDate, cursor.dueDate), gt(tasks.id, cursor.id)),
              )
          : or(
              lt(ranked, cursor.rank!),
              and(eq(ranked, cursor.rank!), gt(tasks.id, cursor.id)),
            );
      const rows = await ctx.tx
        .select({
          ...taskColumns,
          projectName: projects.name,
          projectStatus: projects.status,
          cycleName: projectCycles.name,
          milestoneName: projectMilestones.name,
          rank: sql<number>`${ranked}`.mapWith(Number),
        })
        .from(tasks)
        .innerJoin(projects, projectJoin)
        .leftJoin(
          projectCycles,
          and(
            eq(projectCycles.organizationId, tasks.organizationId),
            eq(projectCycles.id, tasks.cycleId),
          ),
        )
        .leftJoin(
          projectMilestones,
          and(
            eq(projectMilestones.organizationId, tasks.organizationId),
            eq(projectMilestones.id, tasks.milestoneId),
          ),
        )
        .where(and(taskFilterConditions(input, ctx), after))
        .orderBy(
          ...(input.sort === "due"
            ? [sql`${tasks.dueDate} asc nulls last`, tasks.id]
            : [sql`${ranked} desc`, tasks.id]),
        )
        .limit(input.limit + 1);
      const page = await hydrateTasks(
        ctx.tx,
        ctx.organizationId,
        rows.slice(0, input.limit),
      );
      const workflows = await projectWorkflows(
        ctx.tx,
        ctx.organizationId,
        page.map((row) => row.projectId),
      );
      const last = page.at(-1);
      const members = ctx.permissions.includes("member:read")
        ? await workspaceMemberNames(ctx.tx, ctx.organizationId, [
            ...new Set(
              page.flatMap((row) => (row.assigneeId ? [row.assigneeId] : [])),
            ),
          ])
        : [];
      return {
        rows: page.map(({ rank: _rank, ...row }) => ({
          ...row,
          statusName:
            workflows
              .get(row.projectId)
              ?.statuses.find((status) => status.key === row.status)?.name ??
            row.status,
          assigneeName:
            members.find((member) => member.id === row.assigneeId)?.name ??
            null,
        })),
        nextCursor:
          rows.length > input.limit && last
            ? {
                dueDate: last.dueDate,
                id: last.id,
                ...(input.sort === "due" ? {} : { rank: last.rank }),
              }
            : null,
      };
    },
  });

  const personal = (ctx: ActionContext) =>
    and(
      eq(taskViews.organizationId, ctx.organizationId),
      eq(taskViews.userId, ctx.actor.id),
    );
  const base = {
    permission: "project:read",
    authorize: async (_: unknown, ctx: ActionContext) => {
      await requireWorkspaceMember(ctx);
    },
  };
  async function changed(
    ctx: ActionContext,
    id: string,
    version: number,
    operation: "saved" | "deleted",
  ) {
    await bus.publish(
      {
        id: randomUUID(),
        organizationId: ctx.organizationId,
        aggregateId: id,
        type: "projects.task-view.changed",
        occurredAt: new Date().toISOString(),
        actor: ctx.actor,
        payload: { id, version, operation },
      },
      { tx: ctx.tx },
    );
  }
  actions.register("projects", {
    ...base,
    name: "projects.taskView.get",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    description:
      "Read one personal task view, including a view outside the first list page. Other members' views are unavailable.",
    input: z.strictObject({ id: z.uuid() }),
    output: TaskSavedView.nullable(),
    handler: async ({ id }, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(taskViews)
        .where(and(personal(ctx), eq(taskViews.id, id)));
      return row ? TaskSavedView.parse(row) : null;
    },
  });
  actions.register("projects", {
    ...base,
    name: "projects.taskView.list",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    description:
      "List only the current member's saved task filters by ID. Saved views do not grant access to their results.",
    input: ListRecords,
    output: z.array(TaskSavedView),
    handler: (input, ctx) =>
      ctx.tx
        .select()
        .from(taskViews)
        .where(
          and(
            personal(ctx),
            input.after ? gt(taskViews.id, input.after) : undefined,
          ),
        )
        .orderBy(taskViews.id)
        .limit(input.limit),
  });
  actions.register("projects", {
    ...base,
    name: "projects.taskView.create",
    mutation: true,
    riskTier: "internal_write",
    description:
      "Save personal task filters. Available to viewers without granting project write access.",
    input: TaskViewFields,
    output: TaskSavedView,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .insert(taskViews)
        .values({
          ...input,
          organizationId: ctx.organizationId,
          userId: ctx.actor.id,
          id: randomUUID(),
        })
        .returning();
      const saved = TaskSavedView.parse(row);
      await changed(ctx, saved.id, saved.version, "saved");
      return saved;
    },
  });
  actions.register("projects", {
    ...base,
    name: "projects.taskView.update",
    mutation: true,
    riskTier: "internal_write",
    description:
      "Replace the current member's saved filters at the expected version.",
    input: UpdateTaskView,
    output: TaskSavedView,
    handler: async ({ id, expectedVersion, ...fields }, ctx) => {
      const [row] = await ctx.tx
        .update(taskViews)
        .set({
          ...(fields.name !== undefined ? { name: fields.name } : {}),
          ...(fields.filters !== undefined ? { filters: fields.filters } : {}),
          version: expectedVersion + 1,
        })
        .where(
          and(
            personal(ctx),
            eq(taskViews.id, id),
            eq(taskViews.version, expectedVersion),
          ),
        )
        .returning();
      if (!row)
        throw new ActionError(
          "CONFLICT",
          "View missing or changed; reload before saving",
        );
      const saved = TaskSavedView.parse(row);
      await changed(ctx, saved.id, saved.version, "saved");
      return saved;
    },
  });
  actions.register("projects", {
    ...base,
    name: "projects.taskView.delete",
    mutation: true,
    riskTier: "internal_write",
    description:
      "Delete the current member's saved view at the expected version. Tasks are unchanged.",
    input: DeleteTaskView,
    output: z.strictObject({ id: z.uuid() }),
    handler: async ({ id, expectedVersion }, ctx) => {
      const [row] = await ctx.tx
        .delete(taskViews)
        .where(
          and(
            personal(ctx),
            eq(taskViews.id, id),
            eq(taskViews.version, expectedVersion),
          ),
        )
        .returning({ id: taskViews.id });
      if (!row)
        throw new ActionError(
          "CONFLICT",
          "View missing or changed; reload before deleting",
        );
      await changed(ctx, id, expectedVersion, "deleted");
      return row;
    },
  });
}
