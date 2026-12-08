import { sql } from "drizzle-orm";
import type { z } from "zod";
import { MessageStats, MessageStatsInput } from "@owneverything/contracts";
import { requireWorkspaceMember, type ServerPlugin } from "@owneverything/core";
import { channelMembers, channels, messages } from "./schema.ts";

type Row = z.infer<typeof MessageStats>["rows"][number];
const int = (value: unknown) => Number(value ?? 0);

/**
 * `messaging.message.stats` (ADR 0055): messages per channel per UTC week over
 * channels the caller can read now. Direct conversations are combined into
 * one row so a report never lists them by participant.
 */
export function installMessageStats({
  actions,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("messaging", {
    name: "messaging.message.stats",
    description:
      "Count messages and replies posted per UTC week in channels the caller can read, excluding deleted messages. The busiest channels are listed; direct conversations and remaining channels are combined. For current workspace members; windows span at most 371 days.",
    permission: "messaging:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: MessageStatsInput,
    output: MessageStats,
    // Current human members only; agents and services cannot read workspace-wide statistics.
    authorize: async (_input, ctx) => {
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      const from = sql`${input.from}::timestamptz`;
      const to = sql`${input.to}::timestamptz`;
      const readable = sql`
        from ${messages} m
        join ${channels} c on c.organization_id = m.organization_id and c.id = m.channel_id
        where m.organization_id = ${ctx.organizationId}
          and m.deleted_at is null
          and (c.visibility = 'workspace' or exists (
            select 1 from ${channelMembers} cm
            where cm.organization_id = c.organization_id and cm.channel_id = c.id
              and cm.user_id = ${ctx.actor.id}))`;
      const inWindow = sql`and m.created_at::timestamptz >= ${from} and m.created_at::timestamptz < ${to}`;
      const [first] = await ctx.tx.execute(
        sql`select extract(epoch from min(m.created_at::timestamptz)) * 1000 as since ${readable}`,
      );
      const weekly = await ctx.tx.execute(sql`
        select c.id, c.name, c.visibility,
          to_char(date_trunc('week', m.created_at::timestamptz at time zone 'UTC'), 'YYYY-MM-DD') as week_start,
          count(*) as count
        ${readable} ${inWindow}
        group by 1, 2, 3, 4 order by 4`);
      const byChannel = new Map<
        string,
        { name: string; direct: boolean; total: number; weeks: Map<string, number> }
      >();
      for (const row of weekly) {
        const id = String(row["id"]);
        const entry = byChannel.get(id) ?? {
          name: String(row["name"]),
          direct: row["visibility"] === "direct",
          total: 0,
          weeks: new Map<string, number>(),
        };
        const week = String(row["week_start"]);
        entry.total += int(row["count"]);
        entry.weeks.set(week, (entry.weeks.get(week) ?? 0) + int(row["count"]));
        byChannel.set(id, entry);
      }
      const combine = (
        kind: Row["kind"],
        name: string,
        entries: { total: number; weeks: Map<string, number> }[],
      ): Row => {
        const weeks = new Map<string, number>();
        for (const entry of entries)
          for (const [week, count] of entry.weeks)
            weeks.set(week, (weeks.get(week) ?? 0) + count);
        return {
          kind,
          channelId: null,
          name,
          channels: entries.length,
          total: entries.reduce((sum, entry) => sum + entry.total, 0),
          weeks: [...weeks]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([weekStart, count]) => ({ weekStart, count })),
        };
      };
      const named = [...byChannel]
        .filter(([, entry]) => !entry.direct)
        .sort(
          ([, a], [, b]) => b.total - a.total || a.name.localeCompare(b.name),
        );
      const listed = named.slice(0, input.channelLimit);
      const rest = named.slice(input.channelLimit).map(([, entry]) => entry);
      const direct = [...byChannel.values()].filter((entry) => entry.direct);
      const rows: Row[] = listed.map(([id, entry]) => ({
        ...combine("channel", entry.name, [entry]),
        channelId: id,
      }));
      if (direct.length) rows.push(combine("direct", "Direct messages", direct));
      if (rest.length) rows.push(combine("other", "Other channels", rest));
      const since = first?.["since"];
      return MessageStats.parse({
        since:
          since === null || since === undefined
            ? null
            : new Date(Number(since)).toISOString(),
        total: rows.reduce((sum, row) => sum + row.total, 0),
        rows,
      });
    },
  });
}
