import { sql, type SQL } from "drizzle-orm";
import { StatsWindow, TicketStats } from "@owneverything/contracts";
import { requireWorkspaceMember, type ServerPlugin } from "@owneverything/core";
import { tickets } from "./schema.ts";

const int = (value: unknown) => Number(value ?? 0);
const week = (expression: string) =>
  sql.raw(
    `to_char(date_trunc('week', (${expression})::timestamptz at time zone 'UTC'), 'YYYY-MM-DD')`,
  );

/**
 * `support.ticket.stats` (ADR 0055): tickets opened and resolved per UTC week,
 * unresolved tickets by queue, status category and priority, and SLA outcomes
 * against the due times ADR 0053 stores on each ticket. Merged tickets count as
 * opened but never as resolved, and have no SLA outcome.
 */
export function installTicketStats({
  actions,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("support", {
    name: "support.ticket.stats",
    description:
      "Aggregate tickets opened and resolved per UTC week, unresolved tickets by queue, status category and priority, and first-response and resolution SLA targets met or missed per week. Computed on request for current workspace members; windows span at most 371 days.",
    permission: "support:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: StatsWindow,
    output: TicketStats,
    // Current human members only; agents and services cannot read workspace-wide statistics.
    authorize: async (_input, ctx) => {
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      const from = sql`${input.from}::timestamptz`;
      const to = sql`${input.to}::timestamptz`;
      const scope = sql`organization_id = ${ctx.organizationId}`;
      const between = (expression: SQL) =>
        sql`${expression} >= ${from} and ${expression} < ${to}`;
      const opened = between(sql.raw("created_at::timestamptz"));
      const resolved = sql`status_category in ('resolved', 'closed') and merged_into_id is null and resolved_at is not null and ${between(sql.raw("resolved_at::timestamptz"))}`;
      const unresolved = sql.raw(`status_category in ('new', 'open', 'pending')`);
      const [summary] = await ctx.tx.execute(sql`
        select
          extract(epoch from min(created_at::timestamptz)) * 1000 as since,
          count(*) filter (where ${opened}) as opened_total,
          count(*) filter (where ${resolved}) as resolved_total,
          count(*) filter (where ${unresolved}) as open_total
        from ${tickets} where ${scope}`);
      const weekly = await ctx.tx.execute(sql`
        select 'opened' as kind, ${week("created_at")} as week_start, count(*) as count
          from ${tickets} where ${scope} and ${opened} group by 2
        union all
        select 'resolved' as kind, ${week("resolved_at")} as week_start, count(*) as count
          from ${tickets} where ${scope} and ${resolved} group by 2
        order by 2`);
      const queues = await ctx.tx.execute(sql`
        select queue, status_category, count(*) as count from ${tickets}
        where ${scope} and ${unresolved} group by 1, 2 order by 1, 2`);
      const priorities = await ctx.tx.execute(sql`
        select priority, count(*) as count from ${tickets}
        where ${scope} and ${unresolved} group by 1 order by 1`);
      /** One SLA target: decided at the earlier of completion and recorded breach. */
      const outcomes = async (done: string, due: string, breach: string) => {
        const decided = `least(${done}::timestamptz, ${breach}::timestamptz)`;
        const rows = await ctx.tx.execute(sql`
          select ${week(decided)} as week_start,
            count(*) filter (where ${sql.raw(`${breach} is null and ${done}::timestamptz <= ${due}::timestamptz`)}) as met,
            count(*) filter (where ${sql.raw(`${breach} is not null or ${done}::timestamptz > ${due}::timestamptz`)}) as missed
          from ${tickets}
          where ${scope} and merged_into_id is null and ${sql.raw(`${due} is not null`)}
            and ${sql.raw(`(${done} is not null or ${breach} is not null)`)}
            and ${between(sql.raw(decided))}
          group by 1 order by 1`);
        const weeks = rows.map((row) => ({
          weekStart: String(row["week_start"]),
          met: int(row["met"]),
          missed: int(row["missed"]),
        }));
        return {
          met: weeks.reduce((n, w) => n + w.met, 0),
          missed: weeks.reduce((n, w) => n + w.missed, 0),
          weeks,
        };
      };
      const weeks = (kind: string) =>
        weekly
          .filter((row) => row["kind"] === kind)
          .map((row) => ({
            weekStart: String(row["week_start"]),
            count: int(row["count"]),
          }));
      const since = summary?.["since"];
      return TicketStats.parse({
        since:
          since === null || since === undefined
            ? null
            : new Date(Number(since)).toISOString(),
        opened: weeks("opened"),
        openedTotal: int(summary?.["opened_total"]),
        resolved: weeks("resolved"),
        resolvedTotal: int(summary?.["resolved_total"]),
        open: {
          total: int(summary?.["open_total"]),
          byQueueCategory: queues.map((row) => ({
            queue: row["queue"],
            category: row["status_category"],
            count: int(row["count"]),
          })),
          byPriority: priorities.map((row) => ({
            priority: row["priority"],
            count: int(row["count"]),
          })),
        },
        sla: {
          firstResponse: await outcomes(
            "first_responded_at",
            "first_response_due_at",
            "first_response_breached_at",
          ),
          resolution: await outcomes(
            "resolved_at",
            "resolution_due_at",
            "resolution_breached_at",
          ),
        },
      });
    },
  });
}
