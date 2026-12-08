import { sql } from "drizzle-orm";
import { TaskStats, TaskStatsInput } from "@owneverything/contracts";
import { requireWorkspaceMember, type ServerPlugin } from "@owneverything/core";
import { projects, taskActivity, tasks } from "./schema.ts";

const epoch = (ms: unknown) =>
  ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString();
const int = (value: unknown) => Number(value ?? 0);
const created = sql.raw(`'[{"field":"created"}]'::jsonb`);
const statusChange = sql.raw(`'[{"field":"status"}]'::jsonb`);
const week = (column: string) =>
  sql.raw(
    `to_char(date_trunc('week', ${column} at time zone 'UTC'), 'YYYY-MM-DD')`,
  );

/**
 * `projects.task.stats` (ADR 0055): throughput, open work and cycle time from
 * stored tasks and their append-only activity. A task's creation time is its
 * `created` activity entry; its completion time is its latest status change
 * (or creation) while it is currently in the completed category. Tasks created
 * before task activity existed have neither and are reported as unrecorded.
 */
export function installTaskStats({
  actions,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("projects", {
    name: "projects.task.stats",
    description:
      "Aggregate task throughput (created and completed per UTC week), open tasks by status category and priority, median cycle time and the oldest open tasks, over every project or one. Computed on request for current workspace members; windows span at most 371 days.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: TaskStatsInput,
    output: TaskStats,
    // Current human members only; agents and services cannot read workspace-wide statistics.
    authorize: async (_input, ctx) => {
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      const from = sql`${input.from}::timestamptz`;
      const to = sql`${input.to}::timestamptz`;
      const scoped = sql`
        select t.id, t.project_id, t.title, t.number, t.status_category, t.priority, p.key,
          (select min(a.occurred_at) from ${taskActivity} a
            where a.organization_id = t.organization_id and a.task_id = t.id
              and a.changes @> ${created}) as created_at,
          (select a.occurred_at from ${taskActivity} a
            where a.organization_id = t.organization_id and a.task_id = t.id
              and (a.changes @> ${statusChange} or a.changes @> ${created})
            order by a.version desc, a.occurred_at desc limit 1) as status_at
        from ${tasks} t
        join ${projects} p on p.organization_id = t.organization_id and p.id = t.project_id
        where t.organization_id = ${ctx.organizationId}
          ${input.projectId ? sql`and t.project_id = ${input.projectId.toLowerCase()}` : sql``}`;
      const open = sql.raw(`status_category not in ('completed', 'cancelled')`);
      const done = sql`status_category = 'completed' and status_at >= ${from} and status_at < ${to}`;
      const [summary] = await ctx.tx.execute(sql`
        with scoped as (${scoped})
        select
          extract(epoch from min(created_at)) * 1000 as since,
          count(*) filter (where ${open}) as open_total,
          count(*) filter (where ${open} and created_at is null) as open_unrecorded,
          count(*) filter (where status_category = 'completed' and status_at is null) as completed_unrecorded,
          count(*) filter (where created_at >= ${from} and created_at < ${to}) as created_total,
          count(*) filter (where ${done}) as completed_total,
          count(*) filter (where ${done} and created_at is not null) as cycle_count,
          percentile_cont(0.5) within group (order by extract(epoch from status_at - created_at) / 3600.0)
            filter (where ${done} and created_at is not null) as median_hours
        from scoped`);
      const weekly = await ctx.tx.execute(sql`
        with scoped as (${scoped})
        select 'created' as kind, ${week("created_at")} as week_start, count(*) as count
          from scoped where created_at >= ${from} and created_at < ${to} group by 2
        union all
        select 'completed' as kind, ${week("status_at")} as week_start, count(*) as count
          from scoped where ${done} group by 2
        order by 2`);
      const categories = await ctx.tx.execute(sql`
        with scoped as (${scoped})
        select status_category, count(*) as count from scoped where ${open}
        group by 1 order by 1`);
      const priorities = await ctx.tx.execute(sql`
        with scoped as (${scoped})
        select priority, count(*) as count from scoped where ${open}
        group by 1 order by 1`);
      const oldest = await ctx.tx.execute(sql`
        with scoped as (${scoped})
        select id, project_id, title, number, key, status_category, priority,
          extract(epoch from created_at) * 1000 as created_ms
        from scoped where ${open} and created_at is not null
        order by created_at, id limit 10`);
      const weeks = (kind: string) =>
        weekly
          .filter((row) => row["kind"] === kind)
          .map((row) => ({
            weekStart: String(row["week_start"]),
            count: int(row["count"]),
          }));
      const median = summary?.["median_hours"];
      return TaskStats.parse({
        since: epoch(summary?.["since"]),
        created: weeks("created"),
        createdTotal: int(summary?.["created_total"]),
        completed: weeks("completed"),
        completedTotal: int(summary?.["completed_total"]),
        cycleTime: {
          count: int(summary?.["cycle_count"]),
          medianHours:
            median === null || median === undefined
              ? null
              : Math.max(0, Number(median)),
        },
        open: {
          total: int(summary?.["open_total"]),
          byCategory: categories.map((row) => ({
            category: row["status_category"],
            count: int(row["count"]),
          })),
          byPriority: priorities.map((row) => ({
            priority: row["priority"],
            count: int(row["count"]),
          })),
          unrecorded: int(summary?.["open_unrecorded"]),
        },
        completedUnrecorded: int(summary?.["completed_unrecorded"]),
        oldestOpen: oldest.map((row) => ({
          id: row["id"],
          identifier: `${String(row["key"])}-${String(row["number"])}`,
          title: row["title"],
          projectId: row["project_id"],
          createdAt: epoch(row["created_ms"]),
          statusCategory: row["status_category"],
          priority: row["priority"],
        })),
      });
    },
  });
}
