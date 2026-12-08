import { and, desc, eq, inArray, lt } from "drizzle-orm";
import { z } from "zod";
import {
  ListTaskActivity,
  ResolveTaskIdentifier,
  TaskActivityEntry,
  TaskRecord,
  TaskRelations,
} from "@owneverything/contracts";
import {
  ActionError,
  isManagedAgent,
  requireManagedAgentGrant,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { projects, taskActivity, taskBlocks, tasks } from "./schema.ts";
import {
  identifierCondition,
  parseIdentifier,
  projectJoin,
  readTasks,
} from "./task-store.ts";

/** Relations, activity and identifier lookup for the task panel (ADR 0046). */
export function installTaskDetails({
  actions,
}: Parameters<ServerPlugin["install"]>[0]) {
  async function authorizeTask(id: string, ctx: ActionContext) {
    if (!(await isManagedAgent(ctx))) return;
    const [task] = await ctx.tx
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(and(eq(tasks.organizationId, ctx.organizationId), eq(tasks.id, id)));
    if (!task) throw new ActionError("NOT_FOUND", "Task is not available");
    await requireManagedAgentGrant(ctx, "project", task.projectId);
  }
  actions.register("projects", {
    name: "projects.task.resolve",
    description:
      "Find a task by its identifier, such as ONB-12. Identifiers using a project's earlier key still resolve.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    input: ResolveTaskIdentifier,
    output: TaskRecord.nullable(),
    authorize: async ({ identifier }, ctx) => {
      if (!(await isManagedAgent(ctx))) return;
      const parsed = parseIdentifier(identifier);
      if (!parsed) return;
      const [task] = await ctx.tx
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(
          and(
            eq(tasks.organizationId, ctx.organizationId),
            identifierCondition(ctx.organizationId, parsed),
          ),
        );
      if (task) await requireManagedAgentGrant(ctx, "project", task.projectId);
    },
    handler: async ({ identifier }, ctx) => {
      const parsed = parseIdentifier(identifier);
      if (!parsed) return null;
      return (
        (
          await readTasks(
            ctx.tx,
            ctx.organizationId,
            identifierCondition(ctx.organizationId, parsed),
            1,
          )
        )[0] ?? null
      );
    },
  });
  actions.register("projects", {
    name: "projects.task.relations",
    description:
      "Read a task's parent, sub-issues, blocking tasks and the tasks it blocks, with identifiers and statuses.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    input: z.strictObject({ id: z.uuid() }),
    output: TaskRelations,
    authorize: ({ id }, ctx) => authorizeTask(id, ctx),
    handler: async ({ id }, ctx) => {
      const summary = {
        id: tasks.id,
        title: tasks.title,
        status: tasks.status,
        statusCategory: tasks.statusCategory,
        number: tasks.number,
        key: projects.key,
      };
      const select = (where: ReturnType<typeof and>) =>
        ctx.tx
          .select(summary)
          .from(tasks)
          .innerJoin(projects, projectJoin)
          .where(and(eq(tasks.organizationId, ctx.organizationId), where))
          .orderBy(tasks.number)
          .limit(100);
      const shape = (rows: Awaited<ReturnType<typeof select>>) =>
        rows.map(({ number, key, ...row }) => ({
          ...row,
          identifier: `${key}-${number}`,
        }));
      const [task] = await ctx.tx
        .select({ parentId: tasks.parentId })
        .from(tasks)
        .where(and(eq(tasks.organizationId, ctx.organizationId), eq(tasks.id, id)));
      if (!task) throw new ActionError("NOT_FOUND", "Task is not available");
      const edges = await ctx.tx
        .select()
        .from(taskBlocks)
        .where(
          and(
            eq(taskBlocks.organizationId, ctx.organizationId),
            eq(taskBlocks.blockedId, id),
          ),
        );
      const blocking = await ctx.tx
        .select()
        .from(taskBlocks)
        .where(
          and(
            eq(taskBlocks.organizationId, ctx.organizationId),
            eq(taskBlocks.blockerId, id),
          ),
        );
      const byIds = async (ids: string[]) =>
        ids.length ? shape(await select(inArray(tasks.id, ids))) : [];
      return TaskRelations.parse({
        parent: task.parentId
          ? ((await byIds([task.parentId]))[0] ?? null)
          : null,
        children: shape(await select(eq(tasks.parentId, id))),
        blockedBy: await byIds(edges.map((edge) => edge.blockerId)),
        blocks: await byIds(blocking.map((edge) => edge.blockedId)),
      });
    },
  });
  actions.register("projects", {
    name: "projects.task.activity",
    description:
      "List a task's recorded changes, newest first: status, assignee, priority, labels, relations and other fields, with actor and time.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    input: ListTaskActivity,
    output: z.array(TaskActivityEntry),
    authorize: ({ taskId }, ctx) => authorizeTask(taskId, ctx),
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(taskActivity)
        .where(
          and(
            eq(taskActivity.organizationId, ctx.organizationId),
            eq(taskActivity.taskId, input.taskId),
            input.beforeVersion
              ? lt(taskActivity.version, input.beforeVersion)
              : undefined,
          ),
        )
        .orderBy(desc(taskActivity.version), desc(taskActivity.occurredAt))
        .limit(input.limit);
      return rows.map(({ organizationId: _, ...row }) => ({
        ...row,
        occurredAt: row.occurredAt.toISOString(),
      }));
    },
  });
}
