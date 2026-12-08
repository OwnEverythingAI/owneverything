import { sql } from "drizzle-orm";
import { DocumentStats, StatsWindow } from "@owneverything/contracts";
import { requireWorkspaceMember, type ActionRegistry } from "@owneverything/core";
import { documents, grants, revisions, spaces } from "./schema.ts";

const int = (value: unknown) => Number(value ?? 0);

/**
 * `documents.document.stats` (ADR 0055): documents created per UTC week in
 * spaces the caller can read now. A document's creation time is its first
 * revision.
 */
export function registerDocumentStats(actions: ActionRegistry) {
  actions.register("documents", {
    name: "documents.document.stats",
    description:
      "Count documents created (first revision) per UTC week and by kind, in spaces the caller can read. For current workspace members; windows span at most 371 days.",
    permission: "documents:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: StatsWindow,
    output: DocumentStats,
    // Current human members only; agents and services cannot read workspace-wide statistics.
    authorize: async (_input, ctx) => {
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      const from = sql`${input.from}::timestamptz`;
      const to = sql`${input.to}::timestamptz`;
      const readable = sql`
        from ${documents} d
        join ${revisions} r on r.organization_id = d.organization_id and r.document_id = d.id and r.version = 1
        join ${spaces} s on s.organization_id = d.organization_id and s.id = d.space_id
        where d.organization_id = ${ctx.organizationId}
          and (s.visibility = 'workspace' or s.owner_id = ${ctx.actor.id} or exists (
            select 1 from ${grants} g
            where g.organization_id = s.organization_id and g.space_id = s.id
              and g.user_id = ${ctx.actor.id}))`;
      const inWindow = sql`and r.created_at::timestamptz >= ${from} and r.created_at::timestamptz < ${to}`;
      const [first] = await ctx.tx.execute(
        sql`select extract(epoch from min(r.created_at::timestamptz)) * 1000 as since ${readable}`,
      );
      const weekly = await ctx.tx.execute(sql`
        select to_char(date_trunc('week', r.created_at::timestamptz at time zone 'UTC'), 'YYYY-MM-DD') as week_start,
          count(*) as count
        ${readable} ${inWindow} group by 1 order by 1`);
      const kinds = await ctx.tx.execute(sql`
        select d.kind, count(*) as count ${readable} ${inWindow} group by 1 order by 1`);
      const since = first?.["since"];
      const created = weekly.map((row) => ({
        weekStart: String(row["week_start"]),
        count: int(row["count"]),
      }));
      return DocumentStats.parse({
        since:
          since === null || since === undefined
            ? null
            : new Date(Number(since)).toISOString(),
        created,
        createdTotal: created.reduce((sum, row) => sum + row.count, 0),
        byKind: kinds.map((row) => ({ kind: row["kind"], count: int(row["count"]) })),
      });
    },
  });
}
