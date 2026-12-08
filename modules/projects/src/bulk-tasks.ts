import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  BulkUpdateTasks,
  TaskRecord,
} from "@owneverything/contracts";
import {
  ActionError,
  requireWorkspaceMember,
  type ServerPlugin,
} from "@owneverything/core";
import { projectMilestones, tasks } from "./schema.ts";
import { checkCycle } from "./task-store.ts";

export function installBulkTasks({
  actions,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("projects", {
    name: "projects.task.bulkUpdate",
    description:
      "Atomically update status, assignee, due date, priority, labels, cycle or milestone for up to 50 explicitly selected tasks. Requires current human membership and each expected version. Uses the existing task-update behavior and same-transaction events; a status missing from any selected task's workflow or an incompatible milestone rejects the whole batch.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    input: BulkUpdateTasks,
    output: z.array(TaskRecord),
    touches: (_, tasks) => tasks.map((t) => ({ module: "projects", type: "task", id: t.id })),
    authorize: async (_, ctx) => {
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      if (input.changes.cycleId) {
        await checkCycle(ctx, input.changes.cycleId);
      }
      if (input.changes.milestoneId) {
        const [milestone] = await ctx.tx
          .select({
            id: projectMilestones.id,
            projectId: projectMilestones.projectId,
          })
          .from(projectMilestones)
          .where(
            and(
              eq(projectMilestones.organizationId, ctx.organizationId),
              eq(projectMilestones.id, input.changes.milestoneId),
            ),
          )
          .for("key share");
        if (!milestone) {
          throw new ActionError(
            "INVALID_INPUT",
            "Milestone is not available in this workspace",
          );
        }
        const selectedRows = await ctx.tx
          .select({ id: tasks.id, projectId: tasks.projectId })
          .from(tasks)
          .where(
            and(
              eq(tasks.organizationId, ctx.organizationId),
              inArray(
                tasks.id,
                input.tasks.map((t) => t.id),
              ),
            ),
          );
        if (selectedRows.some((row) => row.projectId !== milestone.projectId)) {
          throw new ActionError(
            "INVALID_INPUT",
            "Selected tasks must belong to the milestone's project",
          );
        }
      }
      const saved = new Map<string, z.infer<typeof TaskRecord>>();
      // Consistent lock order prevents opposite-order bulk selections from deadlocking.
      for (const selected of [...input.tasks].sort((a, b) =>
        a.id.toLowerCase().localeCompare(b.id.toLowerCase()),
      )) {
        const [row] = await ctx.tx
          .select()
          .from(tasks)
          .where(
            and(
              eq(tasks.organizationId, ctx.organizationId),
              eq(tasks.id, selected.id),
            ),
          );
        if (!row || row.version !== selected.expectedVersion)
          throw new ActionError(
            "CONFLICT",
            "A selected task is unavailable or changed. Refresh and select the tasks again; no changes were saved.",
          );
        const current = TaskRecord.parse(
          await actions.invoke("projects.task.get", { id: selected.id }, ctx),
        );
        const remove = new Set(
          (input.changes.removeLabelIds ?? []).map((id) => id.toLowerCase()),
        );
        const labelIds =
          input.changes.addLabelIds || input.changes.removeLabelIds
            ? [
                ...new Set([
                  ...current.labelIds,
                  ...(input.changes.addLabelIds ?? []).map((id) =>
                    id.toLowerCase(),
                  ),
                ]),
              ].filter((id) => !remove.has(id))
            : undefined;
        const result = TaskRecord.parse(
          await actions.invoke(
            "projects.task.update",
            {
              id: current.id,
              expectedVersion: selected.expectedVersion,
              title: current.title,
              description: current.description,
              status: input.changes.status ?? current.status,
              assigneeId:
                input.changes.assigneeId === undefined
                  ? current.assigneeId
                  : input.changes.assigneeId,
              dueDate:
                input.changes.dueDate === undefined
                  ? current.dueDate
                  : input.changes.dueDate,
              ...(input.changes.priority
                ? { priority: input.changes.priority }
                : {}),
              ...(labelIds ? { labelIds } : {}),
              ...(input.changes.cycleId !== undefined
                ? { cycleId: input.changes.cycleId }
                : {}),
              ...(input.changes.milestoneId !== undefined
                ? { milestoneId: input.changes.milestoneId }
                : {}),
            },
            ctx,
          ),
        );
        saved.set(selected.id, result);
      }
      return input.tasks.map((task) => saved.get(task.id)!);
    },
  });
}
