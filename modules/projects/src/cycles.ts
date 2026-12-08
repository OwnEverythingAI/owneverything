import { randomUUID } from "node:crypto";
import { and, asc, eq, getTableColumns, gt, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CompleteCycle,
  CompleteCycleResult,
  CreateCycle,
  ListCycles,
  ProjectCycle,
  UpdateCycle,
} from "@owneverything/contracts";
import {
  ActionError,
  isManagedAgent,
  requireManagedAgent,
  requireWorkspaceMember,
  touchRecord,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { ProjectCycleChanged } from "./index.ts";
import { projectCycles, projects, taskActivity, tasks } from "./schema.ts";

/** Workspace-scoped cycles and atomic rollover (ADR 0066). */
export function installCycles({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  const scope = (ctx: ActionContext) =>
    eq(projectCycles.organizationId, ctx.organizationId);

  async function operatorOnly(_input: unknown, ctx: ActionContext) {
    if (await isManagedAgent(ctx))
      throw new ActionError(
        "FORBIDDEN",
        "This operation is unavailable to managed agents",
      );
  }

  async function authorizeRead(_input: unknown, ctx: ActionContext) {
    if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
    if (await isManagedAgent(ctx)) await requireManagedAgent(ctx);
  }

  async function lockCycles(ctx: ActionContext) {
    await ctx.tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["projects.cycle", ctx.organizationId])}, 0))`,
    );
  }

  async function publishCycle(
    ctx: ActionContext,
    row: typeof projectCycles.$inferSelect,
    operation: "created" | "updated" | "completed",
  ) {
    await bus.publish(
      {
        id: randomUUID(),
        organizationId: ctx.organizationId,
        aggregateId: row.id,
        type: ProjectCycleChanged.type,
        occurredAt: new Date().toISOString(),
        actor: ctx.actor,
        payload: ProjectCycleChanged.payload.parse({
          id: row.id,
          version: row.version,
          status: row.status,
          operation,
        }),
      },
      { tx: ctx.tx },
    );
  }

  const cycleColumns = {
    ...getTableColumns(projectCycles),
    totalTasks:
      sql<number>`(select count(*) from ${tasks} t where t.organization_id = "project_cycles"."organization_id" and t.cycle_id = "project_cycles"."id")`.mapWith(
        Number,
      ),
    completedTasks:
      sql<number>`(select count(*) from ${tasks} t join ${projects} p on p.organization_id = t.organization_id and p.id = t.project_id where t.organization_id = "project_cycles"."organization_id" and t.cycle_id = "project_cycles"."id" and t.status_category = any(p.done_categories))`.mapWith(
        Number,
      ),
  };

  async function readCycle(ctx: ActionContext, id: string) {
    const [row] = await ctx.tx
      .select(cycleColumns)
      .from(projectCycles)
      .where(and(scope(ctx), eq(projectCycles.id, id)));
    return row ? ProjectCycle.parse(row) : null;
  }

  actions.register("projects", {
    name: "projects.cycle.list",
    description:
      "List workspace cycles ordered by cycle number with total and completed task counts; use after to paginate.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    input: ListCycles,
    output: z.array(ProjectCycle),
    authorize: authorizeRead,
    handler: async (input, ctx) => {
      let afterNumber: number | undefined;
      if (input.after) {
        const [cursor] = await ctx.tx
          .select({ number: projectCycles.number })
          .from(projectCycles)
          .where(and(scope(ctx), eq(projectCycles.id, input.after)));
        if (!cursor)
          throw new ActionError("INVALID_INPUT", "Invalid cycle cursor");
        afterNumber = cursor.number;
      }
      const rows = await ctx.tx
        .select(cycleColumns)
        .from(projectCycles)
        .where(
          and(
            scope(ctx),
            input.status ? eq(projectCycles.status, input.status) : undefined,
            afterNumber !== undefined
              ? gt(projectCycles.number, afterNumber)
              : undefined,
          ),
        )
        .orderBy(asc(projectCycles.number))
        .limit(input.limit);
      return rows.map((row) => ProjectCycle.parse(row));
    },
  });

  actions.register("projects", {
    name: "projects.cycle.get",
    description: "Read one workspace cycle with task counts.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    input: z.strictObject({ id: z.uuid() }),
    output: ProjectCycle.nullable(),
    authorize: authorizeRead,
    handler: async ({ id }, ctx) => readCycle(ctx, id),
  });

  actions.register("projects", {
    name: "projects.cycle.create",
    description:
      "Create a workspace cycle. At most one cycle may be active at a time.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    managedAgentCallable: false,
    input: CreateCycle,
    output: ProjectCycle,
    touches: (_, c) => [{ module: "projects", type: "cycle", id: c.id }],
    authorize: operatorOnly,
    handler: async (input, ctx) => {
      await lockCycles(ctx);
      if (input.status === "active") {
        const [active] = await ctx.tx
          .select({ id: projectCycles.id })
          .from(projectCycles)
          .where(and(scope(ctx), eq(projectCycles.status, "active")))
          .limit(1);
        if (active)
          throw new ActionError(
            "CONFLICT",
            "Another cycle is already active; complete it before activating a new cycle",
          );
      }
      const [maxRow] = await ctx.tx
        .select({
          max: sql<number>`coalesce(max(${projectCycles.number}), 0)`.mapWith(
            Number,
          ),
        })
        .from(projectCycles)
        .where(scope(ctx));
      const number = (maxRow?.max ?? 0) + 1;
      const name = input.name ?? `Cycle ${number}`;
      const [row] = await ctx.tx
        .insert(projectCycles)
        .values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          number,
          name,
          startDate: input.startDate,
          endDate: input.endDate,
          status: input.status,
          autoRollover: input.autoRollover,
        })
        .returning();
      await publishCycle(ctx, row!, "created");
      return ProjectCycle.parse({
        ...row!,
        totalTasks: 0,
        completedTasks: 0,
      });
    },
  });

  actions.register("projects", {
    name: "projects.cycle.update",
    description:
      "Update an upcoming or active cycle at the expected version. Completed cycles cannot be edited.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    managedAgentCallable: false,
    input: UpdateCycle,
    output: ProjectCycle,
    touches: (_, c) => [{ module: "projects", type: "cycle", id: c.id }],
    authorize: operatorOnly,
    handler: async ({ id, expectedVersion, ...fields }, ctx) => {
      await lockCycles(ctx);
      const [row] = await ctx.tx
        .select()
        .from(projectCycles)
        .where(and(scope(ctx), eq(projectCycles.id, id)))
        .for("update");
      if (!row || row.version !== expectedVersion)
        throw new ActionError(
          "CONFLICT",
          "Cycle missing or changed; refresh before saving",
        );
      if (row.status === "completed")
        throw new ActionError("CONFLICT", "Completed cycles cannot be edited");
      const nextStartDate = fields.startDate ?? row.startDate;
      const nextEndDate = fields.endDate ?? row.endDate;
      if (nextStartDate > nextEndDate)
        throw new ActionError(
          "INVALID_INPUT",
          "End date must not precede start date",
        );
      if (fields.status === "active" && row.status !== "active") {
        const [active] = await ctx.tx
          .select({ id: projectCycles.id })
          .from(projectCycles)
          .where(
            and(
              scope(ctx),
              eq(projectCycles.status, "active"),
              ne(projectCycles.id, row.id),
            ),
          )
          .limit(1);
        if (active)
          throw new ActionError(
            "CONFLICT",
            "Another cycle is already active; complete it before activating a new cycle",
          );
      }
      const [updated] = await ctx.tx
        .update(projectCycles)
        .set({
          ...(fields.name !== undefined ? { name: fields.name } : {}),
          ...(fields.startDate !== undefined
            ? { startDate: fields.startDate }
            : {}),
          ...(fields.endDate !== undefined ? { endDate: fields.endDate } : {}),
          ...(fields.status !== undefined ? { status: fields.status } : {}),
          ...(fields.autoRollover !== undefined
            ? { autoRollover: fields.autoRollover }
            : {}),
          version: row.version + 1,
        })
        .where(and(scope(ctx), eq(projectCycles.id, row.id)))
        .returning();
      await publishCycle(ctx, updated!, "updated");
      return (await readCycle(ctx, updated!.id))!;
    },
  });

  actions.register("projects", {
    name: "projects.cycle.complete",
    description:
      "Complete a cycle and atomically roll unfinished tasks into the target or earliest upcoming cycle (or backlog). Optionally activates the target cycle.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    managedAgentCallable: false,
    input: CompleteCycle,
    output: CompleteCycleResult,
    touches: (_, r) => [
      { module: "projects", type: "cycle", id: r.completedCycle.id },
      ...(r.targetCycle
        ? [{ module: "projects", type: "cycle", id: r.targetCycle.id }]
        : []),
    ],
    authorize: operatorOnly,
    handler: async (input, ctx) => {
      await lockCycles(ctx);
      const [row] = await ctx.tx
        .select()
        .from(projectCycles)
        .where(and(scope(ctx), eq(projectCycles.id, input.id)))
        .for("update");
      if (!row || row.version !== input.expectedVersion)
        throw new ActionError(
          "CONFLICT",
          "Cycle missing or changed; refresh before completing",
        );
      if (row.status === "completed")
        throw new ActionError("CONFLICT", "Cycle is already completed");

      let target: typeof projectCycles.$inferSelect | null = null;
      if (input.targetCycleId === null) {
        target = null;
      } else if (input.targetCycleId !== undefined) {
        if (input.targetCycleId.toLowerCase() === row.id)
          throw new ActionError(
            "INVALID_INPUT",
            "Cannot roll over a cycle into itself",
          );
        const [explicit] = await ctx.tx
          .select()
          .from(projectCycles)
          .where(and(scope(ctx), eq(projectCycles.id, input.targetCycleId)))
          .for("update");
        if (!explicit)
          throw new ActionError(
            "INVALID_INPUT",
            "Target cycle is not available in this workspace",
          );
        if (explicit.status === "completed")
          throw new ActionError(
            "INVALID_INPUT",
            "Cannot roll over into a completed cycle",
          );
        target = explicit;
      } else if (row.autoRollover) {
        const [upcoming] = await ctx.tx
          .select()
          .from(projectCycles)
          .where(
            and(
              scope(ctx),
              eq(projectCycles.status, "upcoming"),
              ne(projectCycles.id, row.id),
            ),
          )
          .orderBy(asc(projectCycles.startDate), asc(projectCycles.number))
          .limit(1)
          .for("update");
        target = upcoming ?? null;
      }

      if (
        target &&
        input.activateTarget &&
        target.status === "upcoming" &&
        row.status !== "active"
      ) {
        const [otherActive] = await ctx.tx
          .select({ id: projectCycles.id })
          .from(projectCycles)
          .where(
            and(
              scope(ctx),
              eq(projectCycles.status, "active"),
              ne(projectCycles.id, row.id),
            ),
          )
          .limit(1);
        if (otherActive)
          throw new ActionError(
            "CONFLICT",
            "Another cycle is already active; complete it before activating a new cycle",
          );
      }

      const unfinished = await ctx.tx
        .select({
          id: tasks.id,
          projectId: tasks.projectId,
          version: tasks.version,
        })
        .from(tasks)
        .where(
          and(
            eq(tasks.organizationId, ctx.organizationId),
            eq(tasks.cycleId, row.id),
            sql`exists (select 1 from ${projects} p where p.organization_id = ${tasks.organizationId} and p.id = ${tasks.projectId} and not (${tasks.statusCategory} = any(p.done_categories)))`,
          ),
        )
        .orderBy(asc(tasks.id))
        .for("update");

      const nextCycleId = target?.id ?? null;
      if (unfinished.length) {
        const updatedTasks = await ctx.tx
          .update(tasks)
          .set({
            cycleId: nextCycleId,
            version: sql`${tasks.version} + 1`,
          })
          .where(
            and(
              eq(tasks.organizationId, ctx.organizationId),
              inArray(
                tasks.id,
                unfinished.map((t) => t.id),
              ),
            ),
          )
          .returning({
            id: tasks.id,
            projectId: tasks.projectId,
            version: tasks.version,
          });
        await ctx.tx.insert(taskActivity).values(
          updatedTasks.map((t) => ({
            organizationId: ctx.organizationId,
            id: randomUUID(),
            taskId: t.id,
            version: t.version,
            actor: ctx.actor,
            changes: [{ field: "cycle" as const, from: row.id, to: nextCycleId }],
          })),
        );
        for (const t of updatedTasks) {
          touchRecord(ctx, { module: "projects", type: "task", id: t.id });
          touchRecord(ctx, {
            module: "projects",
            type: "project",
            id: t.projectId,
          });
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

      // Mark completed FIRST so the partial unique index project_cycles_active_idx
      // never hits a 23505 violation when activating the target cycle.
      const [completedRow] = await ctx.tx
        .update(projectCycles)
        .set({
          status: "completed",
          version: row.version + 1,
        })
        .where(and(scope(ctx), eq(projectCycles.id, row.id)))
        .returning();
      await publishCycle(ctx, completedRow!, "completed");

      let activatedRow: typeof projectCycles.$inferSelect | null = null;
      if (target && input.activateTarget && target.status === "upcoming") {
        const [nextActive] = await ctx.tx
          .update(projectCycles)
          .set({
            status: "active",
            version: target.version + 1,
          })
          .where(and(scope(ctx), eq(projectCycles.id, target.id)))
          .returning();
        activatedRow = nextActive!;
        await publishCycle(ctx, activatedRow, "updated");
      }

      const completedCycle = (await readCycle(ctx, completedRow!.id))!;
      const targetCycle = target
        ? ((await readCycle(ctx, (activatedRow ?? target).id))!)
        : null;
      return {
        completedCycle,
        targetCycle,
        rolledOverCount: unfinished.length,
      };
    },
  });
}
