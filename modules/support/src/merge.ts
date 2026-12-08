import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  MergeTickets,
  TicketMergeResult,
  TicketRelationChange,
  TicketRelations,
  UnmergeTicket,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { notes, relations, tickets } from "./schema.ts";
import { currentDesk, lockDesk, workflowFor } from "./desk.ts";
import { pickSla, withCategory } from "./sla.ts";
import {
  eventPublisher,
  inWorkspace,
  loadTicket,
  present,
  type TicketRow,
} from "./store.ts";

const label = (row: { subject: string; id: string }) =>
  `“${row.subject}” (#${row.id.slice(0, 8)})`;
const summary = (row: TicketRow) => ({
  id: row.id,
  subject: row.subject,
  status: row.status,
  statusCategory: row.statusCategory,
  queue: row.queue,
  version: row.version,
});
const MAX_RELATED = 50;

export function installMerging({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  const publish = eventPublisher(bus);
  /** Lock both tickets in ID order so concurrent merges cannot deadlock. */
  async function lockPair(ctx: ActionContext, a: string, b: string) {
    const rows = await ctx.tx
      .select()
      .from(tickets)
      .where(and(inWorkspace(ctx), inArray(tickets.id, [a, b])))
      .orderBy(asc(tickets.id))
      .for("update");
    const find = (id: string) =>
      rows.find((row) => row.id.toLowerCase() === id.toLowerCase());
    return [find(a), find(b)] as const;
  }
  async function note(ctx: ActionContext, ticketId: string, body: string) {
    const id = randomUUID();
    await ctx.tx.insert(notes).values({
      organizationId: ctx.organizationId,
      id,
      ticketId,
      body,
      author: ctx.actor,
      createdAt: new Date().toISOString(),
    });
    await publish("support.note.created", ticketId, { id, ticketId }, ctx);
  }
  actions.register("support", {
    name: "support.ticket.merge",
    description:
      "Merge the source ticket into the target: the source moves to its queue's first closed status with a pointer to the target, and both receive an internal note. Notes and links stay on the source and are referenced from the target. Reversible with support.ticket.unmerge.",
    permission: "support:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: MergeTickets,
    output: TicketMergeResult,
    touches: (_, r) => [r.source, r.target].map((t) => ({ module: "support", type: "ticket", id: t.id })),
    handler: async (input, ctx) => {
      await lockDesk(ctx, "shared");
      const [source, target] = await lockPair(ctx, input.sourceId, input.targetId);
      if (
        !source ||
        !target ||
        source.version !== input.sourceExpectedVersion ||
        target.version !== input.targetExpectedVersion
      )
        throw new ActionError(
          "CONFLICT",
          "A ticket is unavailable or changed. Refresh and choose again; nothing was merged.",
        );
      if (source.mergedIntoId)
        throw new ActionError("INVALID_INPUT", "This ticket is already merged");
      if (target.mergedIntoId)
        throw new ActionError(
          "INVALID_INPUT",
          "Choose a ticket that is not itself merged into another",
        );
      const [children] = await ctx.tx
        .select({ count: sql<number>`count(*)`.mapWith(Number) })
        .from(tickets)
        .where(and(inWorkspace(ctx), eq(tickets.mergedIntoId, source.id)));
      if (children!.count)
        throw new ActionError(
          "INVALID_INPUT",
          "Other tickets are merged into this one; unmerge them first",
        );
      const { content } = await currentDesk(ctx);
      const closed = workflowFor(content, source.queue).statuses.find(
        (status) => status.category === "closed",
      )!;
      const now = new Date().toISOString();
      const [row] = await ctx.tx
        .update(tickets)
        .set({
          status: closed.key,
          statusCategory: closed.category,
          mergedIntoId: target.id,
          mergedFromStatus: source.status,
          ...withCategory(pickSla(source), "closed", now, source.createdAt),
          updatedAt: now,
          version: sql`${tickets.version} + 1`,
        })
        .where(and(inWorkspace(ctx), eq(tickets.id, source.id)))
        .returning();
      await note(ctx, source.id, `Merged into ${label(target)}.`);
      await note(
        ctx,
        target.id,
        `Merged ${label(source)} into this ticket. Its notes and links stay on that ticket.`,
      );
      await publish(
        "support.ticket.changed",
        source.id,
        { id: source.id, version: row!.version },
        ctx,
      );
      await publish(
        "support.ticket.merged",
        source.id,
        { sourceId: source.id, targetId: target.id },
        ctx,
      );
      return { source: present(row!), target: present(target) };
    },
  });
  actions.register("support", {
    name: "support.ticket.unmerge",
    description:
      "Reverse a merge: restore the ticket's status from before the merge (or its queue's default status if that status was removed) and clear the pointer.",
    permission: "support:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: UnmergeTicket,
    output: TicketMergeResult,
    touches: (_, r) => [r.source, r.target].map((t) => ({ module: "support", type: "ticket", id: t.id })),
    handler: async ({ id, expectedVersion }, ctx) => {
      await lockDesk(ctx, "shared");
      const current = await loadTicket(ctx, id);
      if (!current.mergedIntoId)
        throw new ActionError("INVALID_INPUT", "This ticket is not merged");
      const [source, target] = await lockPair(ctx, id, current.mergedIntoId);
      if (!source || !target || source.version !== expectedVersion)
        throw new ActionError(
          "CONFLICT",
          "Ticket changed; refresh before unmerging",
        );
      const workflow = workflowFor((await currentDesk(ctx)).content, source.queue);
      const status =
        workflow.statuses.find((s) => s.key === source.mergedFromStatus) ??
        workflow.statuses.find((s) => s.key === workflow.defaultStatus)!;
      const now = new Date().toISOString();
      const [row] = await ctx.tx
        .update(tickets)
        .set({
          status: status.key,
          statusCategory: status.category,
          mergedIntoId: null,
          mergedFromStatus: null,
          ...withCategory(pickSla(source), status.category, now, source.createdAt),
          updatedAt: now,
          version: sql`${tickets.version} + 1`,
        })
        .where(and(inWorkspace(ctx), eq(tickets.id, source.id)))
        .returning();
      await note(ctx, source.id, `Unmerged from ${label(target)}.`);
      await note(ctx, target.id, `Unmerged ${label(source)} from this ticket.`);
      await publish(
        "support.ticket.changed",
        source.id,
        { id: source.id, version: row!.version },
        ctx,
      );
      await publish(
        "support.ticket.unmerged",
        source.id,
        { sourceId: source.id, targetId: target.id },
        ctx,
      );
      return { source: present(row!), target: present(target) };
    },
  });
  async function relationsOf(ctx: ActionContext, id: string) {
    const ticket = await loadTicket(ctx, id);
    const linked = await ctx.tx
      .select({ lowId: relations.lowId, highId: relations.highId })
      .from(relations)
      .where(
        and(
          eq(relations.organizationId, ctx.organizationId),
          or(eq(relations.lowId, id), eq(relations.highId, id)),
        ),
      )
      .limit(MAX_RELATED);
    const relatedIds = linked.map((r) =>
      r.lowId.toLowerCase() === id.toLowerCase() ? r.highId : r.lowId,
    );
    const ids = [...relatedIds, ...(ticket.mergedIntoId ? [ticket.mergedIntoId] : [])];
    const rows = ids.length
      ? await ctx.tx
          .select()
          .from(tickets)
          .where(and(inWorkspace(ctx), inArray(tickets.id, ids)))
      : [];
    const merged = await ctx.tx
      .select()
      .from(tickets)
      .where(and(inWorkspace(ctx), eq(tickets.mergedIntoId, id)))
      .orderBy(asc(tickets.id))
      .limit(100);
    const byId = new Map(rows.map((row) => [row.id, row]));
    return TicketRelations.parse({
      mergedInto: ticket.mergedIntoId
        ? summary(byId.get(ticket.mergedIntoId)!)
        : null,
      merged: merged.map(summary),
      related: relatedIds
        .map((relatedId) => byId.get(relatedId))
        .filter((row): row is TicketRow => Boolean(row))
        .map(summary)
        .sort((a, b) => a.subject.localeCompare(b.subject) || a.id.localeCompare(b.id)),
    });
  }
  const pair = (a: string, b: string) =>
    a.toLowerCase() < b.toLowerCase()
      ? { lowId: a.toLowerCase(), highId: b.toLowerCase() }
      : { lowId: b.toLowerCase(), highId: a.toLowerCase() };
  actions.register("support", {
    name: "support.ticket.relations",
    description:
      "List a ticket's related tickets, the ticket it is merged into and tickets merged into it.",
    permission: "support:read",
    mutation: false,
    riskTier: "read",
    input: z.strictObject({ id: z.uuid() }),
    output: TicketRelations,
    handler: ({ id }, ctx) => relationsOf(ctx, id),
  });
  actions.register("support", {
    name: "support.ticket.relate",
    description: `Link two tickets as related, in both directions. Repeating an existing link changes nothing. At most ${MAX_RELATED} related tickets each.`,
    permission: "support:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: TicketRelationChange,
    output: TicketRelations,
    handler: async ({ id, relatedId }, ctx) => {
      await loadTicket(ctx, id, true);
      await loadTicket(ctx, relatedId);
      const [count] = await ctx.tx
        .select({ count: sql<number>`count(*)`.mapWith(Number) })
        .from(relations)
        .where(
          and(
            eq(relations.organizationId, ctx.organizationId),
            or(eq(relations.lowId, id), eq(relations.highId, id)),
          ),
        );
      const key = pair(id, relatedId);
      const inserted = await ctx.tx
        .insert(relations)
        .values({
          organizationId: ctx.organizationId,
          ...key,
          createdBy: ctx.actor,
          createdAt: new Date().toISOString(),
        })
        .onConflictDoNothing()
        .returning();
      if (inserted.length) {
        if (count!.count >= MAX_RELATED)
          throw new ActionError(
            "INVALID_INPUT",
            `A ticket can have at most ${MAX_RELATED} related tickets`,
          );
        await publish(
          "support.relation.changed",
          id,
          { ticketId: id, relatedId, linked: true },
          ctx,
        );
      }
      return relationsOf(ctx, id);
    },
  });
  actions.register("support", {
    name: "support.ticket.unrelate",
    description: "Remove a related-ticket link. Removing an absent link changes nothing.",
    permission: "support:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: TicketRelationChange,
    output: TicketRelations,
    handler: async ({ id, relatedId }, ctx) => {
      await loadTicket(ctx, id, true);
      const key = pair(id, relatedId);
      const removed = await ctx.tx
        .delete(relations)
        .where(
          and(
            eq(relations.organizationId, ctx.organizationId),
            eq(relations.lowId, key.lowId),
            eq(relations.highId, key.highId),
          ),
        )
        .returning();
      if (removed.length)
        await publish(
          "support.relation.changed",
          id,
          { ticketId: id, relatedId, linked: false },
          ctx,
        );
      return relationsOf(ctx, id);
    },
  });
}
