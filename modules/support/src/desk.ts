import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ConfigurationRevision,
  PreviewSupportDesk,
  PublishSupportDesk,
  RevertSupportDesk,
  SupportDeskConfiguration,
  SupportDeskHistory,
  SupportDeskPreview,
  SupportDeskState,
  type TicketPriority,
  type TicketStatusMapping,
} from "@owneverything/contracts";
import {
  ActionError,
  configurationHistory,
  configurationRevision,
  currentConfiguration,
  publishConfiguration,
  requireWorkspaceMember,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { tickets } from "./schema.ts";
import { pickSla, withCategory, type SlaPolicy } from "./sla.ts";
import { defaultDesk, workflowFor, type Desk, type Workflow } from "./desk-model.ts";

export { defaultDesk, workflowFor };

export const deskConfigurationKey = "support.desk";
export const deskSchemaVersion = 1;

const lockKey = (ctx: ActionContext) =>
  JSON.stringify(["configuration", ctx.organizationId, deskConfigurationKey]);
/**
 * Ticket writes hold the desk lock shared; publication holds it exclusively
 * (the same key core's publication lock uses), so no write can validate a
 * status against a workflow that a concurrent publication removes.
 */
export async function lockDesk(ctx: ActionContext, mode: "shared" | "exclusive") {
  await ctx.tx.execute(
    mode === "shared"
      ? sql`select pg_advisory_xact_lock_shared(hashtextextended(${lockKey(ctx)}, 0))`
      : sql`select pg_advisory_xact_lock(hashtextextended(${lockKey(ctx)}, 0))`,
  );
}

/** The published desk configuration, or the default when none was published. */
export async function currentDesk(ctx: Pick<ActionContext, "tx" | "organizationId">) {
  const current = await currentConfiguration(
    ctx.tx,
    ctx.organizationId,
    deskConfigurationKey,
  );
  if (current && current.schemaVersion !== deskSchemaVersion)
    throw new ActionError(
      "INVALID_INPUT",
      "The Support desk configuration needs migration before use",
    );
  return {
    content: current ? SupportDeskConfiguration.parse(current.content) : defaultDesk,
    reference: current
      ? { revisionId: current.id, schemaVersion: current.schemaVersion }
      : null,
    current,
  };
}

export function workflowStatus(workflow: Workflow, key: string, queue: string) {
  const status = workflow.statuses.find((entry) => entry.key === key);
  if (!status)
    throw new ActionError(
      "INVALID_INPUT",
      `Status "${key}" is not part of the ${queue} queue's workflow`,
    );
  return status;
}

export function slaPolicyFor(
  desk: Desk,
  reference: { revisionId: string; schemaVersion: number } | null,
  queue: string,
  priority: z.infer<typeof TicketPriority>,
): SlaPolicy | null {
  const match = desk.slaPolicies.find(
    (policy) =>
      (policy.queue === null || policy.queue === queue) &&
      (policy.priority === null || policy.priority === priority),
  );
  return match
    ? {
        firstResponseMinutes: match.firstResponseMinutes,
        resolutionMinutes: match.resolutionMinutes,
        calendar: desk.calendar,
        configuration: reference,
      }
    : null;
}

type Mapping = z.infer<typeof TicketStatusMapping>;
/** Validates a status mapping against the tickets the workspace holds right now. */
async function plan(ctx: ActionContext, content: Desk, mapping: Mapping) {
  const index = new Map(mapping.map((m) => [`${m.queue}\n${m.from}`, m.to]));
  for (const entry of mapping) {
    const workflow = workflowFor(content, entry.queue);
    if (workflow.statuses.some((s) => s.key === entry.from))
      throw new ActionError(
        "INVALID_INPUT",
        `Status "${entry.from}" stays in the ${entry.queue} workflow and cannot be mapped`,
      );
    if (!workflow.statuses.some((s) => s.key === entry.to))
      throw new ActionError(
        "INVALID_INPUT",
        `Map "${entry.from}" to a status in the new ${entry.queue} workflow`,
      );
  }
  const inUse = await ctx.tx
    .select({
      queue: tickets.queue,
      status: tickets.status,
      category: tickets.statusCategory,
      count: sql<number>`count(*)`.mapWith(Number),
    })
    .from(tickets)
    .where(eq(tickets.organizationId, ctx.organizationId))
    .groupBy(tickets.queue, tickets.status, tickets.statusCategory);
  const moves = new Map<string, { queue: string; status: string; to: string; tickets: number }>();
  const unmapped = new Map<string, { queue: string; status: string; tickets: number }>();
  let recategorized = 0;
  const changed = new Set<string>();
  for (const row of inUse) {
    const workflow = workflowFor(content, row.queue);
    const kept = workflow.statuses.find((s) => s.key === row.status);
    const key = `${row.queue}\n${row.status}`;
    if (kept) {
      if (kept.category !== row.category) {
        recategorized += row.count;
        changed.add(key);
      }
      continue;
    }
    changed.add(key);
    const to = index.get(key);
    const bucket = to ? moves : unmapped;
    const existing = bucket.get(key);
    if (existing) existing.tickets += row.count;
    else
      bucket.set(key, {
        queue: row.queue,
        status: row.status,
        tickets: row.count,
        ...(to ? { to } : {}),
      } as never);
  }
  const order = (a: { queue: string; status: string }, b: { queue: string; status: string }) =>
    a.queue.localeCompare(b.queue) || a.status.localeCompare(b.status);
  return {
    preview: SupportDeskPreview.parse({
      content,
      moves: [...moves.values()].sort(order),
      unmapped: [...unmapped.values()].sort(order),
      recategorized,
    }),
    changed: [...changed],
  };
}

export function installDeskConfiguration({
  actions,
  bus,
  configurations,
}: Parameters<ServerPlugin["install"]>[0]) {
  configurations.register("support", {
    key: deskConfigurationKey,
    schemaVersion: deskSchemaVersion,
    schema: SupportDeskConfiguration,
  });
  const publisher = {
    permission: "configuration:publish",
    authorize: async (_: unknown, ctx: ActionContext) => {
      await requireWorkspaceMember(ctx);
    },
  };
  async function apply(
    ctx: ActionContext,
    content: Desk,
    mapping: Mapping,
    expectedRevision: number | null,
  ) {
    await lockDesk(ctx, "exclusive");
    const { preview, changed } = await plan(ctx, content, mapping);
    if (preview.unmapped.length)
      throw new ActionError(
        "INVALID_INPUT",
        `Choose where tickets move for removed statuses: ${preview.unmapped
          .map((entry) => `${entry.queue} · ${entry.status} (${entry.tickets})`)
          .join(", ")}`,
      );
    const revision = await publishConfiguration(
      ctx,
      bus,
      deskConfigurationKey,
      deskSchemaVersion,
      content,
      expectedRevision,
    );
    const index = new Map(mapping.map((m) => [`${m.queue}\n${m.from}`, m.to]));
    const now = new Date().toISOString();
    // Every row whose status moves or whose category changes gets its own version and event.
    const affected = changed.length
      ? await ctx.tx
          .select()
          .from(tickets)
          .where(
            and(
              eq(tickets.organizationId, ctx.organizationId),
              inArray(sql`${tickets.queue} || chr(10) || ${tickets.status}`, changed),
            ),
          )
          .orderBy(tickets.id)
          .for("update")
      : [];
    for (const ticket of affected) {
      const workflow = workflowFor(content, ticket.queue);
      const key =
        workflow.statuses.find((s) => s.key === ticket.status)?.key ??
        index.get(`${ticket.queue}\n${ticket.status}`)!;
      const status = workflow.statuses.find((s) => s.key === key)!;
      if (status.key === ticket.status && status.category === ticket.statusCategory)
        continue;
      const sla = withCategory(pickSla(ticket), status.category, now, ticket.createdAt);
      await ctx.tx
        .update(tickets)
        .set({
          status: status.key,
          statusCategory: status.category,
          ...sla,
          updatedAt: now,
          version: sql`${tickets.version} + 1`,
        })
        .where(and(eq(tickets.organizationId, ctx.organizationId), eq(tickets.id, ticket.id)));
      await bus.publish(
        {
          id: randomUUID(),
          type: "support.ticket.changed",
          aggregateId: ticket.id,
          organizationId: ctx.organizationId,
          occurredAt: now,
          actor: ctx.actor,
          payload: { id: ticket.id, version: ticket.version + 1 },
        },
        { tx: ctx.tx },
      );
    }
    return revision;
  }
  actions.register("support", {
    name: "support.desk.get",
    description:
      "Read the effective Support desk configuration: queue workflows, business calendar, SLA policies and assignment rules.",
    permission: "support:read",
    mutation: false,
    riskTier: "read",
    input: z.strictObject({}),
    output: SupportDeskState,
    handler: async (_, ctx) => {
      const { content, current } = await currentDesk(ctx);
      return { configuration: content, current };
    },
  });
  actions.register("support", {
    ...publisher,
    name: "support.desk.history",
    description:
      "Read desk configuration revisions and which queue statuses currently hold tickets.",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({ before: z.number().int().positive().optional() }),
    output: SupportDeskHistory,
    handler: async ({ before }, ctx) => {
      const inUse = await ctx.tx
        .select({
          queue: tickets.queue,
          status: tickets.status,
          tickets: sql<number>`count(*)`.mapWith(Number),
        })
        .from(tickets)
        .where(eq(tickets.organizationId, ctx.organizationId))
        .groupBy(tickets.queue, tickets.status)
        .orderBy(tickets.queue, tickets.status);
      return {
        current: await currentConfiguration(ctx.tx, ctx.organizationId, deskConfigurationKey),
        history: await configurationHistory(
          ctx.tx,
          ctx.organizationId,
          deskConfigurationKey,
          50,
          before,
        ),
        inUse,
      };
    },
  });
  actions.register("support", {
    ...publisher,
    name: "support.desk.revision.get",
    description: "Read one retained desk configuration revision. Does not change current policy.",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({ id: z.uuid() }),
    output: ConfigurationRevision,
    handler: async ({ id }, ctx) => {
      const row = await configurationRevision(ctx.tx, ctx.organizationId, deskConfigurationKey, id);
      return { ...row, createdAt: row.createdAt.toISOString() };
    },
  });
  actions.register("support", {
    ...publisher,
    name: "support.desk.preview",
    description:
      "Validate an unpublished desk configuration and show which tickets a status mapping would move. Changes nothing.",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: PreviewSupportDesk,
    output: SupportDeskPreview,
    handler: async ({ content, statusMapping }, ctx) =>
      (await plan(ctx, content, statusMapping)).preview,
  });
  actions.register("support", {
    ...publisher,
    name: "support.desk.publish",
    description:
      "Publish an immutable desk configuration revision. Tickets in removed statuses move through the required mapping in the same transaction.",
    mutation: true,
    riskTier: "admin",
    input: PublishSupportDesk,
    output: ConfigurationRevision,
    handler: ({ content, statusMapping, expectedRevision }, ctx) =>
      apply(ctx, content, statusMapping, expectedRevision),
  });
  actions.register("support", {
    ...publisher,
    name: "support.desk.revert",
    description:
      "Publish an earlier desk configuration as a new revision, validated against today's schema and tickets.",
    mutation: true,
    riskTier: "admin",
    input: RevertSupportDesk,
    output: ConfigurationRevision,
    handler: async ({ revisionId, statusMapping, expectedRevision }, ctx) => {
      const previous = await configurationRevision(
        ctx.tx,
        ctx.organizationId,
        deskConfigurationKey,
        revisionId,
      );
      const parsed = SupportDeskConfiguration.safeParse(previous.content);
      if (!parsed.success)
        throw new ActionError(
          "INVALID_INPUT",
          "That revision no longer matches the desk configuration schema",
        );
      return apply(ctx, parsed.data, statusMapping, expectedRevision);
    },
  });
}
