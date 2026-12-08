import { sql } from "drizzle-orm";
import { AlertStats, StatsWindow } from "@owneverything/contracts";
import { requireWorkspaceMember, type ActionRegistry } from "@owneverything/core";
import { alerts } from "./schema.ts";

const int = (value: unknown) => Number(value ?? 0);
const hours = (value: unknown) =>
  value === null || value === undefined ? null : Math.max(0, Number(value));

/**
 * `ops.alert.stats` (ADR 0055). An alert is one deduplicated alert record
 * (source and fingerprint), counted in the week it was first seen; repeat
 * deliveries are not counted again. Resolution time is first seen to the
 * stored resolution of currently resolved alerts.
 */
export function registerAlertStats(actions: ActionRegistry) {
  actions.register("ops", {
    name: "ops.alert.stats",
    description:
      "Aggregate alerts first seen per UTC week and severity, mean and median first-seen-to-resolved hours for alerts resolved in the window, the five services with most new alerts, and currently firing alerts. For current workspace members; windows span at most 371 days.",
    permission: "ops:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: StatsWindow,
    output: AlertStats,
    // Current human members only; agents and services cannot read workspace-wide statistics.
    authorize: async (_input, ctx) => {
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      const from = sql`${input.from}::timestamptz`;
      const to = sql`${input.to}::timestamptz`;
      const scope = sql`organization_id = ${ctx.organizationId}`;
      const seen = sql`first_seen_at::timestamptz >= ${from} and first_seen_at::timestamptz < ${to}`;
      const resolved = sql`status = 'resolved' and resolved_at is not null and resolved_at::timestamptz >= ${from} and resolved_at::timestamptz < ${to}`;
      const duration = sql.raw(
        `extract(epoch from resolved_at::timestamptz - first_seen_at::timestamptz) / 3600.0`,
      );
      const [summary] = await ctx.tx.execute(sql`
        select
          extract(epoch from min(first_seen_at::timestamptz)) * 1000 as since,
          count(*) filter (where ${seen}) as opened_total,
          count(*) filter (where ${resolved}) as resolved_count,
          avg(${duration}) filter (where ${resolved}) as mean_hours,
          percentile_cont(0.5) within group (order by ${duration}) filter (where ${resolved}) as median_hours
        from ${alerts} where ${scope}`);
      const weekly = await ctx.tx.execute(sql`
        select to_char(date_trunc('week', first_seen_at::timestamptz at time zone 'UTC'), 'YYYY-MM-DD') as week_start,
          severity, count(*) as count
        from ${alerts} where ${scope} and ${seen} group by 1, 2 order by 1, 2`);
      const services = await ctx.tx.execute(sql`
        select service, count(*) as count from ${alerts}
        where ${scope} and ${seen} group by 1 order by 2 desc, 1 nulls last limit 5`);
      const firing = await ctx.tx.execute(sql`
        select severity, count(*) as count from ${alerts}
        where ${scope} and status = 'firing' group by 1 order by 1`);
      const since = summary?.["since"];
      return AlertStats.parse({
        since:
          since === null || since === undefined
            ? null
            : new Date(Number(since)).toISOString(),
        opened: weekly.map((row) => ({
          weekStart: String(row["week_start"]),
          severity: row["severity"],
          count: int(row["count"]),
        })),
        openedTotal: int(summary?.["opened_total"]),
        resolved: {
          count: int(summary?.["resolved_count"]),
          meanHours: hours(summary?.["mean_hours"]),
          medianHours: hours(summary?.["median_hours"]),
        },
        topServices: services.map((row) => ({
          service: (row["service"] as string | null) ?? null,
          count: int(row["count"]),
        })),
        firing: {
          total: firing.reduce((sum, row) => sum + int(row["count"]), 0),
          bySeverity: firing.map((row) => ({
            severity: row["severity"],
            count: int(row["count"]),
          })),
        },
      });
    },
  });
}
