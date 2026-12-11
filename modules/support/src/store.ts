import { randomUUID } from "node:crypto";
import {
  and,
  eq,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { z } from "zod";
import { TicketRecord } from "@owneverything/contracts";
import {
  ActionError,
  createNotifications,
  type ActionContext,
  type ActionRegistry,
  type EventBus,
} from "@owneverything/core";
import { tickets } from "./schema.ts";

export type TicketRow = typeof tickets.$inferSelect;
export type Ticket = z.infer<typeof TicketRecord>;

/** The contract shape of a stored ticket. */
export function present(row: TicketRow): Ticket {
  return TicketRecord.parse({
    ...row,
    sla: {
      policy: row.slaPolicy ?? null,
      firstResponseDueAt: row.firstResponseDueAt,
      resolutionDueAt: row.resolutionDueAt,
      firstRespondedAt: row.firstRespondedAt,
      resolvedAt: row.resolvedAt,
      pausedAt: row.slaPausedAt,
      pausedMinutes: row.slaPausedMinutes,
      firstResponseBreachedAt: row.firstResponseBreachedAt,
      resolutionBreachedAt: row.resolutionBreachedAt,
    },
  });
}

export const inWorkspace = (ctx: Pick<ActionContext, "organizationId">) =>
  eq(tickets.organizationId, ctx.organizationId);

export async function loadTicket(
  ctx: ActionContext,
  id: string,
  lock = false,
): Promise<TicketRow> {
  const query = ctx.tx
    .select()
    .from(tickets)
    .where(and(inWorkspace(ctx), eq(tickets.id, id)));
  const [row] = lock ? await query.for("update") : await query;
  if (!row)
    throw new ActionError(
      "NOT_FOUND",
      "Ticket is not available in this workspace",
    );
  return row;
}

export function eventPublisher(bus: EventBus) {
  return async (
    type: string,
    aggregateId: string,
    payload: unknown,
    ctx: ActionContext,
  ) =>
    bus.publish(
      {
        id: randomUUID(),
        type,
        aggregateId,
        organizationId: ctx.organizationId,
        occurredAt: new Date().toISOString(),
        actor: ctx.actor,
        payload,
      },
      { tx: ctx.tx },
    );
}

/** Active targets: an unanswered first response, and resolution. */
const firstActive = and(
  isNull(tickets.firstRespondedAt),
  isNotNull(tickets.firstResponseDueAt),
);
const open = and(
  isNotNull(tickets.slaPolicy),
  sql`${tickets.statusCategory} not in ('resolved', 'closed')`,
);
/** SQL for the SLA states shown in lists, matching `slaState` in sla.ts. */
export function slaCondition(
  state: "breached" | "due_soon" | "on_track" | "paused",
  now: Date,
): SQL {
  const at = now.toISOString();
  const soon = new Date(now.getTime() + 3_600_000).toISOString();
  const running = and(open, isNull(tickets.slaPausedAt));
  // Null due times compare as unknown; coalesce keeps `not (...)` meaningful.
  const breached = sql`coalesce(${or(
    isNotNull(tickets.firstResponseBreachedAt),
    isNotNull(tickets.resolutionBreachedAt),
    and(firstActive, lte(tickets.firstResponseDueAt, at)),
    lte(tickets.resolutionDueAt, at),
  )}, false)`;
  const dueSoon = sql`coalesce(${or(
    and(firstActive, lte(tickets.firstResponseDueAt, soon)),
    lte(tickets.resolutionDueAt, soon),
  )}, false)`;
  const anyTarget = or(firstActive, isNotNull(tickets.resolutionDueAt))!;
  if (state === "paused") return and(open, isNotNull(tickets.slaPausedAt))!;
  if (state === "breached") return and(running, breached)!;
  if (state === "due_soon")
    return and(running, sql`not (${breached})`, dueSoon)!;
  return and(running, anyTarget, sql`not (${breached})`, sql`not (${dueSoon})`)!;
}

/** Shortens a ticket subject for a single-line notification summary. */
function line(value: string) {
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() || "Ticket";
  return text.length > 280 ? `${text.slice(0, 279)}…` : text;
}

/**
 * Tell a ticket's assignee about it in the unified inbox (ADR 0054). Every
 * Support reader can open the ticket, and the assignee is a current member,
 * so the deep link stays within normal access. Never the acting person.
 */
export async function notifyAssignee(
  actions: ActionRegistry,
  ctx: ActionContext,
  ticket: { id: string; subject: string; assigneeId: string | null },
  kind: "assigned" | "sla-breach" | "customer-reply",
  title: string,
  dedupKey: string,
) {
  if (!ticket.assigneeId) return;
  if (kind === "assigned" && ctx.actor.kind === "user" && ctx.actor.id === ticket.assigneeId)
    return;
  await createNotifications(actions, ctx, {
    source: "support",
    kind,
    recipientIds: [ticket.assigneeId],
    title,
    summary: line(ticket.subject),
    record: { module: "support", type: "ticket", id: ticket.id },
    dedupKey,
  });
}
