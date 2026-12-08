import { and, eq, getTableColumns, inArray, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import {
  TaskRecord,
  type TaskActivityChange,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type DbExecutor,
} from "@owneverything/core";
import {
  labels,
  projectCycles,
  projectKeys,
  projectMilestones,
  projects,
  taskBlocks,
  taskLabels,
  tasks,
} from "./schema.ts";

export type Task = z.infer<typeof TaskRecord>;
type Change = z.infer<typeof TaskActivityChange>;

/** Columns for reading tasks with their project's key. */
export const taskColumns = {
  ...getTableColumns(tasks),
  projectKey: projects.key,
};
export const projectJoin = and(
  eq(projects.organizationId, tasks.organizationId),
  eq(projects.id, tasks.projectId),
);

/** Adds identifiers, labels and blockers to raw task rows. Preserves order. */
export async function hydrateTasks<
  T extends typeof tasks.$inferSelect & { projectKey: string },
>(db: DbExecutor, organizationId: string, rows: readonly T[]) {
  const ids = rows.map((row) => row.id);
  const [labelRows, blockRows] = ids.length
    ? await Promise.all([
        db
          .select({ taskId: taskLabels.taskId, labelId: taskLabels.labelId })
          .from(taskLabels)
          .where(
            and(
              eq(taskLabels.organizationId, organizationId),
              inArray(taskLabels.taskId, ids),
            ),
          )
          .orderBy(taskLabels.labelId),
        db
          .select({
            blockedId: taskBlocks.blockedId,
            blockerId: taskBlocks.blockerId,
          })
          .from(taskBlocks)
          .where(
            and(
              eq(taskBlocks.organizationId, organizationId),
              inArray(taskBlocks.blockedId, ids),
            ),
          )
          .orderBy(taskBlocks.blockerId),
      ])
    : [[], []];
  return rows.map((row) => ({
    ...row,
    identifier: `${row.projectKey}-${row.number}`,
    labelIds: labelRows
      .filter((entry) => entry.taskId === row.id)
      .map((entry) => entry.labelId),
    blockedByIds: blockRows
      .filter((entry) => entry.blockedId === row.id)
      .map((entry) => entry.blockerId),
  }));
}

export async function readTasks(
  db: DbExecutor,
  organizationId: string,
  where: SQL | undefined,
  limit = 1000,
) {
  const rows = await db
    .select(taskColumns)
    .from(tasks)
    .innerJoin(projects, projectJoin)
    .where(and(eq(tasks.organizationId, organizationId), where))
    .orderBy(tasks.id)
    .limit(limit);
  return (await hydrateTasks(db, organizationId, rows)).map((row) =>
    TaskRecord.parse(row),
  );
}

export async function readTask(
  db: DbExecutor,
  organizationId: string,
  id: string,
): Promise<Task | null> {
  return (await readTasks(db, organizationId, eq(tasks.id, id)))[0] ?? null;
}

/** Initials of the words in a name, or its first letters; always a valid key. */
export function deriveProjectKey(name: string) {
  const words = name
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  let base = words.map((word) => word[0]!).join("").toUpperCase();
  if (base.length < 2)
    base = words.join("").slice(0, 3).toUpperCase();
  base = base.replace(/^[0-9]+/, "").slice(0, 6);
  return base.length >= 2 ? base : "PRJ";
}

/** Claims a key for a project; keys are never released so old identifiers keep resolving. */
export async function claimProjectKey(
  ctx: ActionContext,
  projectId: string,
  requested: string | undefined,
  name: string,
) {
  // Concurrent creates with the same derived key wait for each other here.
  await ctx.tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["projects.key", ctx.organizationId])}, 0))`,
  );
  const taken = async (key: string) =>
    (
      await ctx.tx
        .select({ projectId: projectKeys.projectId })
        .from(projectKeys)
        .where(
          and(
            eq(projectKeys.organizationId, ctx.organizationId),
            eq(projectKeys.key, key),
          ),
        )
    )[0]?.projectId;
  let key = requested;
  if (key) {
    const owner = await taken(key);
    if (owner && owner !== projectId)
      throw new ActionError(
        "INVALID_INPUT",
        `Project key ${key} is already in use in this workspace`,
      );
    if (owner) return key;
  } else {
    const base = deriveProjectKey(name);
    key = base;
    for (let suffix = 2; await taken(key); suffix += 1) key = `${base}${suffix}`;
  }
  await ctx.tx.insert(projectKeys).values({
    organizationId: ctx.organizationId,
    key,
    projectId,
  });
  return key;
}

const identifierPattern = /^([A-Za-z][A-Za-z0-9]{1,9})-([1-9][0-9]{0,8})$/;
/** Parses `KEY-123` case-insensitively. */
export function parseIdentifier(value: string) {
  const match = identifierPattern.exec(value.trim());
  return match
    ? { key: match[1]!.toUpperCase(), number: Number(match[2]) }
    : null;
}
/** SQL condition matching a task by a current or earlier project key and number. */
export function identifierCondition(
  organizationId: string,
  identifier: { key: string; number: number },
) {
  return and(
    eq(tasks.number, identifier.number),
    sql`exists (select 1 from ${projectKeys} where ${projectKeys.organizationId} = ${organizationId} and ${projectKeys.projectId} = ${tasks.projectId} and ${projectKeys.key} = ${identifier.key})`,
  );
}

export async function checkLabels(
  ctx: ActionContext,
  ids: readonly string[],
  existing: readonly string[],
) {
  if (!ids.length) return;
  const rows = await ctx.tx
    .select({ id: labels.id, archived: labels.archived })
    .from(labels)
    .where(
      and(eq(labels.organizationId, ctx.organizationId), inArray(labels.id, [...ids])),
    );
  const kept = new Set(existing.map((id) => id.toLowerCase()));
  for (const id of ids) {
    const label = rows.find((row) => row.id === id.toLowerCase());
    if (!label)
      throw new ActionError(
        "INVALID_INPUT",
        "A label is not available in this workspace",
      );
    if (label.archived && !kept.has(label.id))
      throw new ActionError(
        "INVALID_INPUT",
        "Archived labels cannot be added to tasks",
      );
  }
}

/** Serializes hierarchy and dependency edits within one project. */
export async function lockRelations(ctx: ActionContext, projectId: string) {
  await ctx.tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["projects.relations", ctx.organizationId, projectId.toLowerCase()])}, 0))`,
  );
}

export async function checkParent(
  ctx: ActionContext,
  task: { id: string | null; projectId: string },
  parentId: string,
) {
  if (task.id && parentId.toLowerCase() === task.id)
    throw new ActionError("INVALID_INPUT", "A task cannot be its own parent");
  const [parent] = await ctx.tx
    .select({
      projectId: tasks.projectId,
      parentId: tasks.parentId,
    })
    .from(tasks)
    .where(
      and(eq(tasks.organizationId, ctx.organizationId), eq(tasks.id, parentId)),
    );
  if (!parent || parent.projectId !== task.projectId)
    throw new ActionError(
      "INVALID_INPUT",
      "Choose a parent task in the same project",
    );
  if (parent.parentId)
    throw new ActionError(
      "INVALID_INPUT",
      "Sub-issues are one level deep; the chosen parent is already a sub-issue",
    );
  if (task.id) {
    const [child] = await ctx.tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.organizationId, ctx.organizationId),
          eq(tasks.parentId, task.id),
        ),
      )
      .limit(1);
    if (child)
      throw new ActionError(
        "INVALID_INPUT",
        "A task with sub-issues cannot become a sub-issue",
      );
  }
}

/** Validates and key-share-locks a workspace cycle before linking a task. */
export async function checkCycle(
  ctx: ActionContext,
  cycleId: string | null | undefined,
) {
  if (!cycleId) return;
  const [row] = await ctx.tx
    .select({ id: projectCycles.id })
    .from(projectCycles)
    .where(
      and(
        eq(projectCycles.organizationId, ctx.organizationId),
        eq(projectCycles.id, cycleId),
      ),
    )
    .for("key share");
  if (!row)
    throw new ActionError(
      "INVALID_INPUT",
      "Cycle is not available in this workspace",
    );
}

/** Validates and key-share-locks a project-scoped milestone before linking a task. */
export async function checkMilestone(
  ctx: ActionContext,
  projectId: string,
  milestoneId: string | null | undefined,
) {
  if (!milestoneId) return;
  const [row] = await ctx.tx
    .select({ id: projectMilestones.id, projectId: projectMilestones.projectId })
    .from(projectMilestones)
    .where(
      and(
        eq(projectMilestones.organizationId, ctx.organizationId),
        eq(projectMilestones.id, milestoneId),
      ),
    )
    .for("key share");
  if (!row || row.projectId !== projectId.toLowerCase())
    throw new ActionError(
      "INVALID_INPUT",
      "Milestone is not available for this project",
    );
}

/** Rejects missing or cross-project blockers and any blocking cycle. */
export async function checkBlockers(
  ctx: ActionContext,
  task: { id: string | null; projectId: string },
  blockerIds: readonly string[],
) {
  if (!blockerIds.length) return;
  const ids = blockerIds.map((id) => id.toLowerCase());
  if (task.id && ids.includes(task.id))
    throw new ActionError("INVALID_INPUT", "A task cannot block itself");
  const rows = await ctx.tx
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(and(eq(tasks.organizationId, ctx.organizationId), inArray(tasks.id, ids)));
  if (
    rows.length !== ids.length ||
    rows.some((row) => row.projectId !== task.projectId)
  )
    throw new ActionError(
      "INVALID_INPUT",
      "Choose blocking tasks from the same project",
    );
  if (!task.id) return;
  const cycle = await ctx.tx.execute(sql`
    with recursive reach(id) as (
      select ${taskBlocks.blockedId} from ${taskBlocks}
        where ${taskBlocks.organizationId} = ${ctx.organizationId} and ${taskBlocks.blockerId} = ${task.id}
      union
      select b.blocked_id from ${taskBlocks} b join reach r on b.blocker_id = r.id
        where b.organization_id = ${ctx.organizationId}
    )
    select id from reach where id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}) limit 1`);
  if (cycle.length)
    throw new ActionError(
      "INVALID_INPUT",
      "That dependency would create a blocking cycle",
    );
}

export async function replaceLabels(
  ctx: ActionContext,
  taskId: string,
  ids: readonly string[],
) {
  await ctx.tx
    .delete(taskLabels)
    .where(
      and(
        eq(taskLabels.organizationId, ctx.organizationId),
        eq(taskLabels.taskId, taskId),
      ),
    );
  if (ids.length)
    await ctx.tx.insert(taskLabels).values(
      ids.map((labelId) => ({
        organizationId: ctx.organizationId,
        taskId,
        labelId: labelId.toLowerCase(),
      })),
    );
}

export async function replaceBlockers(
  ctx: ActionContext,
  taskId: string,
  ids: readonly string[],
) {
  await ctx.tx
    .delete(taskBlocks)
    .where(
      and(
        eq(taskBlocks.organizationId, ctx.organizationId),
        eq(taskBlocks.blockedId, taskId),
      ),
    );
  if (ids.length)
    await ctx.tx.insert(taskBlocks).values(
      ids.map((blockerId) => ({
        organizationId: ctx.organizationId,
        blockedId: taskId,
        blockerId: blockerId.toLowerCase(),
      })),
    );
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length &&
  [...a].map((v) => v.toLowerCase()).sort().join() ===
    [...b].map((v) => v.toLowerCase()).sort().join();

/** Field-level differences recorded in task activity. */
export function taskChanges(before: Task, after: Task): Change[] {
  const changes: Change[] = [];
  const scalar = [
    ["title", "title"],
    ["description", "description"],
    ["status", "status"],
    ["assignee", "assigneeId"],
    ["dueDate", "dueDate"],
    ["priority", "priority"],
    ["estimate", "estimate"],
    ["parent", "parentId"],
    ["cycle", "cycleId"],
    ["milestone", "milestoneId"],
    ["triageState", "triageState"],
  ] as const;
  for (const [field, key] of scalar)
    if (before[key] !== after[key])
      changes.push(
        field === "description"
          ? { field }
          : { field, from: before[key], to: after[key] },
      );
  if (!sameSet(before.labelIds, after.labelIds))
    changes.push({ field: "labels", from: before.labelIds, to: after.labelIds });
  if (!sameSet(before.blockedByIds, after.blockedByIds))
    changes.push({
      field: "blockedBy",
      from: before.blockedByIds,
      to: after.blockedByIds,
    });
  if (JSON.stringify(before.references) !== JSON.stringify(after.references))
    changes.push({ field: "references", from: before.references, to: after.references });
  return changes;
}

export const priorityRank = sql<number>`(case ${tasks.priority} when 'urgent' then 4 when 'high' then 3 when 'medium' then 2 when 'low' then 1 else 0 end)`;
