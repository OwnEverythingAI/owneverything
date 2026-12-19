import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  PreviewTaskWorkflow,
  PublishTaskWorkflow,
  RevertTaskWorkflow,
  TaskWorkflowConfiguration,
  TaskWorkflowHistory,
  TaskWorkflowPreview,
  TaskWorkflowState,
  ConfigurationRevision,
  type WorkflowStatusCategory,
} from "@owneverything/contracts";
import {
  ActionError,
  configurationHistory,
  configurationInstanceKey,
  configurationRevision,
  currentConfiguration,
  isManagedAgent,
  publishConfiguration,
  requireManagedAgentGrant,
  requireWorkspaceMember,
  type ActionContext,
  type DbExecutor,
  type ServerPlugin,
} from "@owneverything/core";
import { projects, taskActivity, tasks } from "./schema.ts";

export type TaskWorkflow = z.infer<typeof TaskWorkflowConfiguration>;
export type StatusCategory = z.infer<typeof WorkflowStatusCategory>;
export const workflowConfigurationKey = "projects.workflow";
export const workflowSchemaVersion = 1;
export const workflowKey = (projectId: string) =>
  configurationInstanceKey(workflowConfigurationKey, projectId.toLowerCase());

/** The hard-coded default (ADR 0015): the four original statuses plus backlog and cancelled. */
export const defaultWorkflow: TaskWorkflow = TaskWorkflowConfiguration.parse({
  statuses: [
    { key: "backlog", name: "Backlog", category: "backlog" },
    { key: "todo", name: "To do", category: "unstarted" },
    { key: "in_progress", name: "In progress", category: "started" },
    { key: "in_review", name: "In review", category: "started" },
    { key: "done", name: "Done", category: "completed" },
    { key: "cancelled", name: "Cancelled", category: "cancelled" },
  ],
  defaultStatus: "todo",
  doneCategories: ["completed", "cancelled"],
});

async function currentWorkflowRevision(
  db: DbExecutor,
  organizationId: string,
  projectId: string,
) {
  const current = await currentConfiguration(
    db,
    organizationId,
    workflowKey(projectId),
  );
  if (current && current.schemaVersion !== workflowSchemaVersion)
    throw new ActionError(
      "INVALID_INPUT",
      "The project workflow needs migration before use",
    );
  return current;
}

/** The published workflow for a project, or the default when none was published. */
export async function projectWorkflow(
  db: DbExecutor,
  organizationId: string,
  projectId: string,
): Promise<TaskWorkflow> {
  const current = await currentWorkflowRevision(db, organizationId, projectId);
  return current
    ? TaskWorkflowConfiguration.parse(current.content)
    : defaultWorkflow;
}

/** Status lookups for several projects at once, e.g. one search page. */
export async function projectWorkflows(
  db: DbExecutor,
  organizationId: string,
  projectIds: readonly string[],
) {
  const result = new Map<string, TaskWorkflow>();
  for (const id of new Set(projectIds))
    result.set(id, await projectWorkflow(db, organizationId, id));
  return result;
}

export function workflowStatus(workflow: TaskWorkflow, key: string) {
  const status = workflow.statuses.find((entry) => entry.key === key);
  if (!status)
    throw new ActionError(
      "INVALID_INPUT",
      `Status "${key}" is not part of this project's workflow`,
    );
  return status;
}

type Mapping = Record<string, string>;
/** Validates a status mapping against the tasks the project holds right now. */
async function planWorkflowChange(
  ctx: ActionContext,
  projectId: string,
  content: TaskWorkflow,
  mapping: Mapping,
) {
  const next = new Map(content.statuses.map((status) => [status.key, status]));
  for (const [from, to] of Object.entries(mapping)) {
    if (next.has(from))
      throw new ActionError(
        "INVALID_INPUT",
        `Status "${from}" stays in the workflow and cannot be mapped`,
      );
    if (!next.has(to))
      throw new ActionError(
        "INVALID_INPUT",
        `Map "${from}" to a status in the new workflow`,
      );
  }
  const inUse = await ctx.tx
    .select({
      status: tasks.status,
      category: tasks.statusCategory,
      count: sql<number>`count(*)`.mapWith(Number),
    })
    .from(tasks)
    .where(
      and(
        eq(tasks.organizationId, ctx.organizationId),
        eq(tasks.projectId, projectId),
      ),
    )
    .groupBy(tasks.status, tasks.statusCategory);
  const moves: { from: string; to: string; tasks: number }[] = [];
  const unmapped: { status: string; tasks: number }[] = [];
  let recategorized = 0;
  for (const row of inUse) {
    const kept = next.get(row.status);
    if (kept) {
      if (kept.category !== row.category) recategorized += row.count;
      continue;
    }
    const target = mapping[row.status];
    if (target) moves.push({ from: row.status, to: target, tasks: row.count });
    else unmapped.push({ status: row.status, tasks: row.count });
  }
  const merged = new Map<string, { from: string; to: string; tasks: number }>();
  for (const move of moves) {
    const existing = merged.get(move.from);
    if (existing) existing.tasks += move.tasks;
    else merged.set(move.from, { ...move });
  }
  const unmappedTotals = new Map<string, number>();
  for (const entry of unmapped)
    unmappedTotals.set(
      entry.status,
      (unmappedTotals.get(entry.status) ?? 0) + entry.tasks,
    );
  return {
    content,
    moves: [...merged.values()].sort((a, b) => a.from.localeCompare(b.from)),
    unmapped: [...unmappedTotals]
      .map(([status, count]) => ({ status, tasks: count }))
      .sort((a, b) => a.status.localeCompare(b.status)),
    recategorized,
  };
}

export function installWorkflows({
  actions,
  bus,
  configurations,
}: Parameters<ServerPlugin["install"]>[0]) {
  configurations.register("projects", {
    key: workflowConfigurationKey,
    schemaVersion: workflowSchemaVersion,
    schema: TaskWorkflowConfiguration,
    instances: true,
  });
  async function projectExists(ctx: ActionContext, id: string, lock = false) {
    const query = ctx.tx
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(eq(projects.organizationId, ctx.organizationId), eq(projects.id, id)),
      );
    const [row] = lock ? await query.for("update") : await query;
    if (!row)
      throw new ActionError(
        "INVALID_INPUT",
        "Project is not available in this workspace",
      );
    return row.id;
  }
  const publisher = {
    permission: "configuration:publish",
    authorize: async (_: unknown, ctx: ActionContext) => {
      await requireWorkspaceMember(ctx);
    },
  };
  async function apply(
    ctx: ActionContext,
    projectId: string,
    expectedRevision: number | null,
    content: TaskWorkflow,
    mapping: Mapping,
  ) {
    // The project row lock orders publication against task writes, which
    // take a key-share lock on the project before validating a status.
    const id = await projectExists(ctx, projectId, true);
    const plan = await planWorkflowChange(ctx, id, content, mapping);
    if (plan.unmapped.length)
      throw new ActionError(
        "INVALID_INPUT",
        `Choose where tasks move for removed statuses: ${plan.unmapped.map((entry) => `${entry.status} (${entry.tasks})`).join(", ")}`,
      );
    const revision = await publishConfiguration(
      ctx,
      bus,
      workflowKey(id),
      workflowSchemaVersion,
      content,
      expectedRevision,
    );
    const statuses = new Map(content.statuses.map((s) => [s.key, s]));
    const current = await ctx.tx
      .select({
        id: tasks.id,
        status: tasks.status,
        category: tasks.statusCategory,
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.organizationId, ctx.organizationId),
          eq(tasks.projectId, id),
        ),
      )
      .orderBy(tasks.id)
      .for("update");
    for (const task of current) {
      const target = statuses.get(task.status) ?? statuses.get(mapping[task.status]!)!;
      if (target.key === task.status && target.category === task.category)
        continue;
      const [row] = await ctx.tx
        .update(tasks)
        .set({
          status: target.key,
          statusCategory: target.category,
          version: sql`${tasks.version} + 1`,
        })
        .where(
          and(
            eq(tasks.organizationId, ctx.organizationId),
            eq(tasks.id, task.id),
          ),
        )
        .returning({ id: tasks.id, version: tasks.version });
      if (target.key !== task.status)
        await ctx.tx.insert(taskActivity).values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          taskId: row!.id,
          version: row!.version,
          actor: ctx.actor,
          changes: [{ field: "status", from: task.status, to: target.key }],
        });
      await bus.publish(
        {
          id: randomUUID(),
          organizationId: ctx.organizationId,
          aggregateId: row!.id,
          type: "projects.task.changed",
          occurredAt: new Date().toISOString(),
          actor: ctx.actor,
          payload: { id: row!.id, version: row!.version },
        },
        { tx: ctx.tx },
      );
    }
    await ctx.tx
      .update(projects)
      .set({ doneCategories: [...content.doneCategories] })
      .where(
        and(eq(projects.organizationId, ctx.organizationId), eq(projects.id, id)),
      );
    return revision;
  }

  actions.register("projects", {
    name: "projects.workflow.get",
    description:
      "Read a project's task workflow: ordered statuses with categories, the default status for new tasks and the categories counted as done. Returns the default workflow until one is published.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    input: z.strictObject({ projectId: z.uuid() }),
    output: TaskWorkflowState,
    authorize: async ({ projectId }, ctx) => {
      if (await isManagedAgent(ctx))
        await requireManagedAgentGrant(ctx, "project", projectId);
    },
    handler: async ({ projectId }, ctx) => {
      const id = await projectExists(ctx, projectId);
      const current = await currentWorkflowRevision(ctx.tx, ctx.organizationId, id);
      return {
        projectId: id,
        workflow: current
          ? TaskWorkflowConfiguration.parse(current.content)
          : defaultWorkflow,
        current,
      };
    },
  });
  actions.register("projects", {
    ...publisher,
    name: "projects.workflow.history",
    description:
      "Read a project's workflow revision history and the statuses currently holding tasks.",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({
      projectId: z.uuid(),
      before: z.number().int().positive().optional(),
    }),
    output: TaskWorkflowHistory,
    handler: async ({ projectId, before }, ctx) => {
      const id = await projectExists(ctx, projectId);
      const inUse = await ctx.tx
        .select({
          status: tasks.status,
          tasks: sql<number>`count(*)`.mapWith(Number),
        })
        .from(tasks)
        .where(
          and(
            eq(tasks.organizationId, ctx.organizationId),
            eq(tasks.projectId, id),
          ),
        )
        .groupBy(tasks.status)
        .orderBy(tasks.status);
      return {
        current: await currentConfiguration(ctx.tx, ctx.organizationId, workflowKey(id)),
        history: await configurationHistory(
          ctx.tx,
          ctx.organizationId,
          workflowKey(id),
          50,
          before,
        ),
        inUse,
      };
    },
  });
  actions.register("projects", {
    ...publisher,
    name: "projects.workflow.revision.get",
    description:
      "Read one retained workflow revision for a project. Does not change the current workflow.",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({ projectId: z.uuid(), id: z.uuid() }),
    output: ConfigurationRevision,
    handler: async ({ projectId, id }, ctx) => {
      const row = await configurationRevision(
        ctx.tx,
        ctx.organizationId,
        workflowKey(projectId),
        id,
      );
      return { ...row, createdAt: row.createdAt.toISOString() };
    },
  });
  actions.register("projects", {
    ...publisher,
    name: "projects.workflow.preview",
    description:
      "Validate an unpublished workflow and status mapping against the project's current tasks. Reports moves and removed statuses that still need a mapping. Changes nothing.",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: PreviewTaskWorkflow,
    output: TaskWorkflowPreview,
    handler: async (input, ctx) => {
      const id = await projectExists(ctx, input.projectId);
      return planWorkflowChange(ctx, id, input.content, input.statusMapping);
    },
  });
  actions.register("projects", {
    ...publisher,
    name: "projects.workflow.publish",
    description:
      "Publish an immutable workflow revision for one project. Every task in a removed status must be mapped to a new status; mapped tasks move in the same transaction with their own events.",
    mutation: true,
    riskTier: "admin",
    governanceCategories: ["destructive"],
    input: PublishTaskWorkflow,
    output: ConfigurationRevision,
    handler: (input, ctx) =>
      apply(
        ctx,
        input.projectId,
        input.expectedRevision,
        input.content,
        input.statusMapping,
      ),
  });
  actions.register("projects", {
    ...publisher,
    name: "projects.workflow.revert",
    description:
      "Publish an earlier workflow revision as a new revision. Validated against today's schema and current tasks; removed statuses in use need a mapping.",
    mutation: true,
    riskTier: "admin",
    governanceCategories: ["destructive"],
    input: RevertTaskWorkflow,
    output: ConfigurationRevision,
    handler: async (input, ctx) => {
      const previous = await configurationRevision(
        ctx.tx,
        ctx.organizationId,
        workflowKey(input.projectId),
        input.revisionId,
      );
      return apply(
        ctx,
        input.projectId,
        input.expectedRevision,
        TaskWorkflowConfiguration.parse(previous.content),
        input.statusMapping,
      );
    },
  });
}
