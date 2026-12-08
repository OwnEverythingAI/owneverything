import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  BulkUpdateTickets,
  TicketRecord,
} from "@owneverything/contracts";
import {
  ActionError,
  requireWorkspaceMember,
  type ServerPlugin,
} from "@owneverything/core";
import { tickets } from "./schema.ts";
import { present } from "./store.ts";

export function installBulkTickets({
  actions,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("support", {
    name: "support.ticket.bulkUpdate",
    description:
      "Atomically triage up to 50 explicitly selected tickets through the existing ticket-update action. Requires a current human member and every expected version.",
    permission: "support:write",
    mutation: true,
    riskTier: "internal_write",
    input: BulkUpdateTickets,
    output: z.array(TicketRecord),
    touches: (_, tickets) => tickets.map((t) => ({ module: "support", type: "ticket", id: t.id })),
    authorize: async (_, ctx) => {
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      const saved = new Map<string, z.infer<typeof TicketRecord>>();
      // All bulk writes take ticket locks in the same order.
      for (const selected of [...input.tickets].sort((a, b) =>
        a.id.toLowerCase().localeCompare(b.id.toLowerCase()),
      )) {
        const [row] = await ctx.tx
          .select()
          .from(tickets)
          .where(
            and(
              eq(tickets.organizationId, ctx.organizationId),
              eq(tickets.id, selected.id),
            ),
          );
        if (!row || row.version !== selected.expectedVersion)
          throw new ActionError(
            "CONFLICT",
            "A selected ticket is unavailable or changed. Refresh and select the tickets again; no changes were saved.",
          );
        const current = present(row);
        const queue = input.changes.queue ?? current.queue;
        const result = TicketRecord.parse(
          await actions.invoke(
            "support.ticket.update",
            {
              id: current.id,
              expectedVersion: selected.expectedVersion,
              subject: current.subject,
              description: current.description,
              companyId: current.companyId,
              projectId: current.projectId,
              status: input.changes.status ?? current.status,
              priority: input.changes.priority ?? current.priority,
              queue,
              assigneeId:
                input.changes.assigneeId === undefined
                  ? current.assigneeId
                  : input.changes.assigneeId,
            },
            ctx,
          ),
        );
        saved.set(selected.id, result);
      }
      return input.tickets.map((ticket) => saved.get(ticket.id)!);
    },
  });
}
