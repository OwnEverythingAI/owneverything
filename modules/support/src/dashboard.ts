import { and, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import {
  SlaSweepResult,
  SupportDashboard,
  SupportDashboardInput,
} from "@owneverything/contracts";
import {
  ActionError,
  requireWorkspaceMember,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { tickets } from "./schema.ts";
import {
  eventPublisher,
  inWorkspace,
  notifyAssignee,
  slaCondition,
} from "./store.ts";

/** Breaches recorded per target per sweep; the rest wait for the next interval. */
const SWEEP_BATCH = 500;
export const slaSweepIntervalMs = 60_000;

export function installDashboard({
  actions,
  bus,
  schedules,
}: Parameters<ServerPlugin["install"]>[0]) {
  const publish = eventPublisher(bus);
  actions.register("support", {
    name: "support.dashboard.get",
    description:
      "Count stored tickets per queue by status, status category and SLA state at request time. `mine` counts the current member's tickets.",
    permission: "support:read",
    mutation: false,
    riskTier: "read",
    input: SupportDashboardInput,
    output: SupportDashboard,
    handler: async ({ assignment }, ctx) => {
      if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
      if (assignment === "mine" && ctx.actor.kind !== "user")
        throw new ActionError(
          "FORBIDDEN",
          "My tickets requires a current workspace member",
        );
      const now = new Date();
      const state = sql<string>`case
        when ${slaCondition("paused", now)} then 'paused'
        when ${slaCondition("breached", now)} then 'breached'
        when ${slaCondition("due_soon", now)} then 'due_soon'
        when ${slaCondition("on_track", now)} then 'on_track'
        else 'none' end`;
      const rows = await ctx.tx
        .select({
          queue: tickets.queue,
          status: tickets.status,
          category: tickets.statusCategory,
          state,
          count: sql<number>`count(*)`.mapWith(Number),
        })
        .from(tickets)
        .where(
          and(
            inWorkspace(ctx),
            assignment === "mine"
              ? eq(tickets.assigneeId, ctx.actor.id)
              : undefined,
          ),
        )
        // Group by position: the parameterized state expression cannot be repeated verbatim.
        .groupBy(sql.raw("1"), sql.raw("2"), sql.raw("3"), sql.raw("4"));
      const queues = new Map<string, z.infer<typeof SupportDashboard>["queues"][number]>();
      for (const row of rows) {
        let entry = queues.get(row.queue);
        if (!entry) {
          entry = {
            queue: row.queue,
            total: 0,
            categories: { new: 0, open: 0, pending: 0, resolved: 0, closed: 0 },
            statuses: [],
            sla: { breached: 0, due_soon: 0, on_track: 0, paused: 0, none: 0 },
          };
          queues.set(row.queue, entry);
        }
        entry.total += row.count;
        entry.categories[row.category] += row.count;
        entry.sla[row.state as keyof typeof entry.sla] += row.count;
        const status = entry.statuses.find((s) => s.status === row.status);
        if (status) status.tickets += row.count;
        else entry.statuses.push({ status: row.status, tickets: row.count });
      }
      return {
        generatedAt: now.toISOString(),
        queues: [...queues.values()].sort((a, b) => a.queue.localeCompare(b.queue)),
      };
    },
  });
  async function breach(
    ctx: ActionContext,
    target: "first_response" | "resolution",
    now: string,
  ) {
    const first = target === "first_response";
    const due = first ? tickets.firstResponseDueAt : tickets.resolutionDueAt;
    const breachedAt = first
      ? tickets.firstResponseBreachedAt
      : tickets.resolutionBreachedAt;
    const candidates = ctx.tx
      .select({ id: tickets.id })
      .from(tickets)
      .where(
        and(
          inWorkspace(ctx),
          sql`${tickets.statusCategory} not in ('resolved', 'closed')`,
          isNull(tickets.slaPausedAt),
          isNull(breachedAt),
          isNotNull(due),
          lte(due, now),
          first ? isNull(tickets.firstRespondedAt) : undefined,
        ),
      )
      .limit(SWEEP_BATCH)
      .for("update", { skipLocked: true });
    // The null check makes each target's breach a one-time record.
    const rows = await ctx.tx
      .update(tickets)
      .set(first ? { firstResponseBreachedAt: now } : { resolutionBreachedAt: now })
      .where(and(inWorkspace(ctx), isNull(breachedAt), inArray(tickets.id, candidates)))
      .returning({
        id: tickets.id,
        queue: tickets.queue,
        priority: tickets.priority,
        dueAt: due,
        subject: tickets.subject,
        assigneeId: tickets.assigneeId,
      });
    for (const row of rows) {
      // The assignee hears about the breach once per target (ADR 0054).
      await notifyAssignee(
        actions,
        ctx,
        row,
        "sla-breach",
        first
          ? "A ticket missed its first-response target"
          : "A ticket missed its resolution target",
        `sla:${row.id}:${target}`,
      );
      await publish(
        "support.sla.breached",
        row.id,
        {
          ticketId: row.id,
          target,
          dueAt: row.dueAt,
          breachedAt: now,
          queue: row.queue,
          priority: row.priority,
        },
        ctx,
      );
    }
    return rows.length;
  }
  actions.register("support", {
    name: "support.sla.sweep",
    description:
      "Record SLA breaches whose due time has passed, once per target, and publish support.sla.breached. Run by the worker about once a minute; service principals only.",
    permission: "support:sla",
    mutation: true,
    riskTier: "admin",
    input: z.strictObject({}),
    output: SlaSweepResult,
    handler: async (_, ctx) => {
      const now = new Date().toISOString();
      return {
        breaches:
          (await breach(ctx, "first_response", now)) +
          (await breach(ctx, "resolution", now)),
      };
    },
  });
  schedules?.register("support", {
    action: "support.sla.sweep",
    intervalMs: slaSweepIntervalMs,
    permissions: ["support:sla"],
    async nextWakeAt({ db, organizationId }) {
      const [row] = await db
        .select({
          firstDue: sql<string | null>`min(${tickets.firstResponseDueAt}) filter (where ${tickets.firstRespondedAt} is null and ${tickets.firstResponseBreachedAt} is null and ${tickets.firstResponseDueAt} is not null)`,
          resolutionDue: sql<string | null>`min(${tickets.resolutionDueAt}) filter (where ${tickets.resolutionBreachedAt} is null and ${tickets.resolutionDueAt} is not null)`,
        })
        .from(tickets)
        .where(
          and(
            eq(tickets.organizationId, organizationId),
            sql`${tickets.statusCategory} not in ('resolved', 'closed')`,
            isNull(tickets.slaPausedAt),
          ),
        );
      const candidates = [row?.firstDue, row?.resolutionDue]
        .map((v) => (v ? Date.parse(v) : Number.NaN))
        .filter((ms) => !Number.isNaN(ms));
      return candidates.length ? new Date(Math.min(...candidates)) : null;
    },
  });
}
