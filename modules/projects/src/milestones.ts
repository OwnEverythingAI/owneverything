import { randomUUID } from "node:crypto";
import { and, asc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CreateMilestone,
  DeleteMilestone,
  ListMilestones,
  ProjectMilestone,
  UpdateMilestone,
} from "@owneverything/contracts";
import {
  ActionError,
  isManagedAgent,
  requireManagedAgentGrant,
  requireWorkspaceMember,
  touchRecord,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { ProjectMilestoneChanged } from "./index.ts";
import { projectMilestones, projects, taskActivity, tasks } from "./schema.ts";

/** Project-scoped milestones (ADR 0066). */
export function installMilestones({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  const scope = (ctx: ActionContext) =>
    eq(projectMilestones.organizationId, ctx.organizationId);

  const stale = () =>
    new ActionError(
      "CONFLICT",
      "Milestone missing or changed; refresh before saving",
    );

  async function managedProject(
    ctx: ActionContext,
    projectId: string,
    write = false,
  ) {
    if (await isManagedAgent(ctx))
      await requireManagedAgentGrant(ctx, "project", projectId, write);
  }

  async function operatorOnly(_input: unknown, ctx: ActionContext) {
    if (await isManagedAgent(ctx))
      throw new ActionError(
        "FORBIDDEN",
        "This operation is unavailable to managed agents",
      );
  }

  async function publishMilestone(
    ctx: ActionContext,
    row: { id: string; projectId: string; version: number },
    operation: "created" | "updated" | "deleted",
  ) {
    await bus.publish(
      {
        id: randomUUID(),
        organizationId: ctx.organizationId,
        aggregateId: row.id,
        type: ProjectMilestoneChanged.type,
        occurredAt: new Date().toISOString(),
        actor: ctx.actor,
        payload: ProjectMilestoneChanged.payload.parse({
          id: row.id,
          projectId: row.projectId,
          version: row.version,
          operation,
        }),
      },
      { tx: ctx.tx },
    );
  }

  const milestoneColumns = {
    ...getTableColumns(projectMilestones),
    totalTasks:
      sql<number>`(select count(*) from ${tasks} t where t.organization_id = "project_milestones"."organization_id" and t.milestone_id = "project_milestones"."id")`.mapWith(
        Number,
      ),
    completedTasks:
      sql<number>`(select count(*) from ${tasks} t join ${projects} p on p.organization_id = t.organization_id and p.id = t.project_id where t.organization_id = "project_milestones"."organization_id" and t.milestone_id = "project_milestones"."id" and t.status_category = any(p.done_categories))`.mapWith(
        Number,
      ),
  };

  async function readMilestone(ctx: ActionContext, id: string) {
    const [row] = await ctx.tx
      .select(milestoneColumns)
      .from(projectMilestones)
      .where(and(scope(ctx), eq(projectMilestones.id, id)));
    return row ? ProjectMilestone.parse(row) : null;
  }

  actions.register("projects", {
    name: "projects.milestone.list",
    description:
      "List a project's milestones ordered by position with total and completed task counts; use after to paginate.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    input: ListMilestones,
    output: z.array(ProjectMilestone),
    authorize: async (input, ctx) => {
      if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
      await managedProject(ctx, input.projectId);
    },
    handler: async (input, ctx) => {
      let cursor: { position: number; id: string } | undefined;
      if (input.after) {
        const [found] = await ctx.tx
          .select({
            position: projectMilestones.position,
            id: projectMilestones.id,
          })
          .from(projectMilestones)
          .where(
            and(
              scope(ctx),
              eq(projectMilestones.projectId, input.projectId),
              eq(projectMilestones.id, input.after),
            ),
          );
        if (!found)
          throw new ActionError("INVALID_INPUT", "Invalid milestone cursor");
        cursor = found;
      }
      const rows = await ctx.tx
        .select(milestoneColumns)
        .from(projectMilestones)
        .where(
          and(
            scope(ctx),
            eq(projectMilestones.projectId, input.projectId),
            input.status
              ? eq(projectMilestones.status, input.status)
              : undefined,
            cursor
              ? sql`(${projectMilestones.position}, ${projectMilestones.id}) > (${cursor.position}, ${cursor.id})`
              : undefined,
          ),
        )
        .orderBy(asc(projectMilestones.position), asc(projectMilestones.id))
        .limit(input.limit);
      return rows.map((row) => ProjectMilestone.parse(row));
    },
  });

  actions.register("projects", {
    name: "projects.milestone.create",
    description: "Create a milestone in an existing workspace project.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: CreateMilestone,
    output: ProjectMilestone,
    touches: (_, m) => [
      { module: "projects", type: "milestone", id: m.id },
      { module: "projects", type: "project", id: m.projectId },
    ],
    authorize: (input, ctx) => managedProject(ctx, input.projectId, true),
    handler: async (input, ctx) => {
      const [project] = await ctx.tx
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.organizationId, ctx.organizationId),
            eq(projects.id, input.projectId),
          ),
        )
        .for("key share");
      if (!project)
        throw new ActionError(
          "INVALID_INPUT",
          "Project is not available in this workspace",
        );
      await ctx.tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["projects.milestone", ctx.organizationId, project.id])}, 0))`,
      );
      let position = input.position;
      if (position === undefined) {
        const [maxRow] = await ctx.tx
          .select({
            next: sql<number>`coalesce(max(${projectMilestones.position}), -1) + 1`.mapWith(
              Number,
            ),
          })
          .from(projectMilestones)
          .where(and(scope(ctx), eq(projectMilestones.projectId, project.id)));
        position = maxRow?.next ?? 0;
      }
      const [row] = await ctx.tx
        .insert(projectMilestones)
        .values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          projectId: project.id,
          name: input.name,
          description: input.description,
          targetDate: input.targetDate,
          status: input.status,
          position,
        })
        .returning();
      await publishMilestone(ctx, row!, "created");
      return ProjectMilestone.parse({
        ...row!,
        totalTasks: 0,
        completedTasks: 0,
      });
    },
  });

  actions.register("projects", {
    name: "projects.milestone.update",
    description: "Update a project milestone at its expected version.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: UpdateMilestone,
    output: ProjectMilestone,
    touches: (_, m) => [
      { module: "projects", type: "milestone", id: m.id },
      { module: "projects", type: "project", id: m.projectId },
    ],
    authorize: async (input, ctx) => {
      if (!(await isManagedAgent(ctx))) return;
      const [located] = await ctx.tx
        .select({ projectId: projectMilestones.projectId })
        .from(projectMilestones)
        .where(and(scope(ctx), eq(projectMilestones.id, input.id)));
      if (!located) throw stale();
      await managedProject(ctx, located.projectId, true);
    },
    handler: async ({ id, expectedVersion, ...fields }, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(projectMilestones)
        .where(and(scope(ctx), eq(projectMilestones.id, id)))
        .for("update");
      if (!row || row.version !== expectedVersion) throw stale();
      const [updated] = await ctx.tx
        .update(projectMilestones)
        .set({
          ...(fields.name !== undefined ? { name: fields.name } : {}),
          ...(fields.description !== undefined
            ? { description: fields.description }
            : {}),
          ...(fields.targetDate !== undefined
            ? { targetDate: fields.targetDate }
            : {}),
          ...(fields.status !== undefined ? { status: fields.status } : {}),
          ...(fields.position !== undefined
            ? { position: fields.position }
            : {}),
          version: row.version + 1,
        })
        .where(and(scope(ctx), eq(projectMilestones.id, row.id)))
        .returning();
      await publishMilestone(ctx, updated!, "updated");
      return (await readMilestone(ctx, updated!.id))!;
    },
  });

  actions.register("projects", {
    name: "projects.milestone.delete",
    description:
      "Delete a project milestone at its expected version and clear milestone references from its tasks.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: DeleteMilestone,
    output: z.strictObject({ id: z.uuid() }),
    touches: (_, r) => [{ module: "projects", type: "milestone", id: r.id }],
    authorize: operatorOnly,
    handler: async ({ id, expectedVersion }, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(projectMilestones)
        .where(and(scope(ctx), eq(projectMilestones.id, id)))
        .for("update");
      if (!row || row.version !== expectedVersion) throw stale();

      const linkedTasks = await ctx.tx
        .select({ id: tasks.id, version: tasks.version })
        .from(tasks)
        .where(
          and(
            eq(tasks.organizationId, ctx.organizationId),
            eq(tasks.milestoneId, row.id),
          ),
        )
        .orderBy(asc(tasks.id))
        .for("update");

      if (linkedTasks.length) {
        const updatedTasks = await ctx.tx
          .update(tasks)
          .set({
            milestoneId: null,
            version: sql`${tasks.version} + 1`,
          })
          .where(
            and(
              eq(tasks.organizationId, ctx.organizationId),
              inArray(
                tasks.id,
                linkedTasks.map((t) => t.id),
              ),
            ),
          )
          .returning({ id: tasks.id, version: tasks.version });
        await ctx.tx.insert(taskActivity).values(
          updatedTasks.map((t) => ({
            organizationId: ctx.organizationId,
            id: randomUUID(),
            taskId: t.id,
            version: t.version,
            actor: ctx.actor,
            changes: [
              { field: "milestone" as const, from: row.id, to: null },
            ],
          })),
        );
        for (const t of updatedTasks) {
          touchRecord(ctx, { module: "projects", type: "task", id: t.id });
          await bus.publish(
            {
              id: randomUUID(),
              organizationId: ctx.organizationId,
              aggregateId: t.id,
              type: "projects.task.changed",
              occurredAt: new Date().toISOString(),
              actor: ctx.actor,
              payload: { id: t.id, version: t.version },
            },
            { tx: ctx.tx },
          );
        }
      }

      touchRecord(ctx, {
        module: "projects",
        type: "project",
        id: row.projectId,
      });

      await ctx.tx
        .delete(projectMilestones)
        .where(and(scope(ctx), eq(projectMilestones.id, row.id)));

      await publishMilestone(ctx, row, "deleted");
      return { id: row.id };
    },
  });
}
