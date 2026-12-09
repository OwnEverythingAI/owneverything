import { z } from "zod";
import { TicketRecord } from "@owneverything/contracts";
import type { WebSearchContribution } from "@owneverything/core/web";
import { loadDesk, ticketSummary } from "./desk-web.tsx";

export const ticketSearch: WebSearchContribution = {
  key: "tickets",
  title: "Tickets",
  permission: "support:read",
  async search({ query, limit, cursor, actions }) {
    const [desk, rows] = await Promise.all([
      loadDesk(actions),
      actions
        .execute("support.ticket.list", {
          query,
          limit,
          ...(cursor ? { after: z.uuid().parse(cursor) } : {}),
        })
        .then((result) => z.array(TicketRecord).parse(result)),
    ]);
    return {
      rows: rows.map((ticket) => ({
        reference: { module: "support", type: "ticket", id: ticket.id },
        title: ticket.subject,
        description: ticketSummary(desk, ticket),
      })),
      nextCursor: rows.length === limit ? rows.at(-1)!.id : null,
    };
  },
};
