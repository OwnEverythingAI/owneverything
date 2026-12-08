import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { TaskRecord, TriageTask } from "@owneverything/contracts";
import {
  ActionError,
  isManagedAgent,
  isWorkspaceMember,
  requireManagedAgentGrant,
  requireWorkspaceMember,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { projects, taskActivity, tasks } from "./schema.ts";
import {
  checkCycle,
  checkMilestone,
  readTask,
  taskChanges,
} from "./task-store.ts";
import { projectWorkflow, workflowStatus } from "./workflow.ts";

/** Workspace triage intake queue actions (ADR 0066). */
export function installTriage({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  const stale = () =>
    new ActionError(
      "CONFLICT",
      "Record missing or changed; refresh before saving",
    );

  async function managedProject(
    ctx: ActionContext,
    projectId: string,
    write = false,
  ) {
    if (await isManagedAgent(ctx))
      await requireManagedAgentGrant(ctx, "project", projectId, write);
  }

  actions.register("projects", {
    name: "projects.task.triage",
    description:
      "Resolve a triaged task: accept into active workflow, decline, mark as duplicate of another task, or snooze.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: TriageTask,
    output: TaskRecord,
    touches: (_, task) => [
      { module: "projects", type: "task", id: task.id },
      { module: "projects", type: "project", id: task.projectId },
      ...(task.cycleId
        ? [{ module: "projects", type: "cycle", id: task.cycleId }]
        : []),
      ...(task.milestoneId
        ? [{ module: "projects", type: "milestone", id: task.milestoneId }]
        : []),
    ],
    authorize: async (input, ctx) => {
      if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
      const [located] = await ctx.tx
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(
          and(
            eq(tasks.organizationId, ctx.organizationId),
            eq(tasks.id, input.id),
          ),
        );
      if (!located) throw stale();
      await managedProject(ctx, located.projectId, true);
      if (input.action === "duplicate" && input.duplicateOfTaskId) {
        if (input.duplicateOfTaskId.toLowerCase() === input.id.toLowerCase())
          throw new ActionError(
            "INVALID_INPUT",
            "A task cannot be marked as a duplicate of itself",
          );
        const [dupTask] = await ctx.tx
          .select({ id: tasks.id, projectId: tasks.projectId })
          .from(tasks)
          .where(
            and(
              eq(tasks.organizationId, ctx.organizationId),
              eq(tasks.id, input.duplicateOfTaskId),
            ),
          );
        if (!dupTask)
          throw new ActionError(
            "INVALID_INPUT",
            "Original task is not available in this workspace",
          );
        await managedProject(ctx, dupTask.projectId, false);
      }
    },
    handler: async (input, ctx) => {
      const [located] = await ctx.tx
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(
          and(
            eq(tasks.organizationId, ctx.organizationId),
            eq(tasks.id, input.id),
          ),
        );
      if (!located) throw stale();

      await ctx.tx
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.organizationId, ctx.organizationId),
            eq(projects.id, located.projectId),
          ),
        )
        .for("key share");

      const [locked] = await ctx.tx
        .select({ version: tasks.version })
        .from(tasks)
        .where(
          and(
            eq(tasks.organizationId, ctx.organizationId),
            eq(tasks.id, input.id),
          ),
        )
        .for("update");
      if (!locked || locked.version !== input.expectedVersion) throw stale();

      const before = (await readTask(ctx.tx, ctx.organizationId, input.id))!;

      if (
        input.assigneeId !== undefined &&
        input.assigneeId !== null &&
        !(await isWorkspaceMember(ctx.tx, ctx.organizationId, input.assigneeId))
      ) {
        throw new ActionError(
          "INVALID_INPUT",
          "Choose an assignee with access to this workspace",
        );
      }
      if (input.cycleId !== undefined) await checkCycle(ctx, input.cycleId);
      if (input.milestoneId !== undefined)
        await checkMilestone(ctx, before.projectId, input.milestoneId);

      const workflow = await projectWorkflow(
        ctx.tx,
        ctx.organizationId,
        before.projectId,
      );
      const explicitStatus =
        input.status !== undefined
          ? workflowStatus(workflow, input.status)
          : undefined;

      let nextTriageState: "accepted" | "declined" | "snoozed" = "accepted";
      let nextStatus = explicitStatus;
      let nextDueDate: string | null | undefined;
      let nextReferences = before.references;

      if (input.action === "accept") {
        nextTriageState = "accepted";
      } else if (input.action === "decline") {
        nextTriageState = "declined";
        if (!nextStatus) {
          const cancelled = workflow.statuses.find(
            (s) => s.category === "cancelled",
          );
          if (cancelled) nextStatus = cancelled;
        }
      } else if (input.action === "duplicate") {
        const dupId = input.duplicateOfTaskId!;
        if (dupId.toLowerCase() === before.id)
          throw new ActionError(
            "INVALID_INPUT",
            "A task cannot be marked as a duplicate of itself",
          );
        const [dupTask] = await ctx.tx
          .select({ id: tasks.id, projectId: tasks.projectId })
          .from(tasks)
          .where(
            and(
              eq(tasks.organizationId, ctx.organizationId),
              eq(tasks.id, dupId),
            ),
          );
        if (!dupTask)
          throw new ActionError(
            "INVALID_INPUT",
            "Original task is not available in this workspace",
          );
        await managedProject(ctx, dupTask.projectId, false);
        nextTriageState = "declined";
        if (!nextStatus) {
          const cancelled = workflow.statuses.find(
            (s) => s.category === "cancelled",
          );
          if (cancelled) nextStatus = cancelled;
        }
        const alreadyLinked = before.references.some(
          (ref) =>
            ref.module === "projects" &&
            ref.type === "task" &&
            ref.id.toLowerCase() === dupTask.id,
        );
        if (!alreadyLinked && before.references.length < 10) {
          nextReferences = [
            ...before.references,
            { module: "projects", type: "task", id: dupTask.id },
          ];
        }
      } else if (input.action === "snooze") {
        nextTriageState = "snoozed";
        if (input.snoozeUntil !== undefined) nextDueDate = input.snoozeUntil;
      }

      await ctx.tx
        .update(tasks)
        .set({
          triageState: nextTriageState,
          ...(nextStatus
            ? { status: nextStatus.key, statusCategory: nextStatus.category }
            : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.assigneeId !== undefined
            ? { assigneeId: input.assigneeId }
            : {}),
          ...(input.cycleId !== undefined
            ? { cycleId: input.cycleId?.toLowerCase() ?? null }
            : {}),
          ...(input.milestoneId !== undefined
            ? { milestoneId: input.milestoneId?.toLowerCase() ?? null }
            : {}),
          ...(nextDueDate !== undefined ? { dueDate: nextDueDate } : {}),
          ...(nextReferences !== before.references
            ? { references: nextReferences }
            : {}),
          version: sql`${tasks.version} + 1`,
        })
        .where(
          and(
            eq(tasks.organizationId, ctx.organizationId),
            eq(tasks.id, before.id),
          ),
        );

      const result = (await readTask(ctx.tx, ctx.organizationId, before.id))!;
      const changes = taskChanges(before, result);
      if (changes.length) {
        await ctx.tx.insert(taskActivity).values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          taskId: result.id,
          version: result.version,
          actor: ctx.actor,
          changes,
        });
      }
      await bus.publish(
        {
          id: randomUUID(),
          organizationId: ctx.organizationId,
          aggregateId: result.id,
          type: "projects.task.changed",
          occurredAt: new Date().toISOString(),
          actor: ctx.actor,
          payload: { id: result.id, version: result.version },
        },
        { tx: ctx.tx },
      );
      return result;
    },
  });
}
