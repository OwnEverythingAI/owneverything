import { z } from "zod";
import { TicketRecord } from "@owneverything/contracts";
import type { WebSearchContribution } from "@owneverything/core/web";

export const ticketSearch: WebSearchContribution = {
  key: "tickets",
  title: "Tickets",
  permission: "support:read",
  async search({ query, limit, cursor, actions }) {
    const rows = z
      .array(TicketRecord)
      .parse(
        await actions.execute("support.ticket.list", {
          query,
          limit,
          ...(cursor ? { after: z.uuid().parse(cursor) } : {}),
        }),
      );
    return {
      rows: rows.map((ticket) => ({
        reference: { module: "support", type: "ticket", id: ticket.id },
        title: ticket.subject,
        description: `${ticket.status.replaceAll("_", " ")} · ${ticket.priority} priority`,
      })),
      nextCursor: rows.length === limit ? rows.at(-1)!.id : null,
    };
  },
};
