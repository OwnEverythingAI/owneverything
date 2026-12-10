import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import type { z } from "zod";
import {
  SearchTickets,
  TicketSearchPage,
  TicketSearchRow,
} from "@owneverything/contracts";
import {
  ActionError,
  companies,
  requireWorkspaceMember,
  workspaceMemberNames,
  type AgentPresentation,
  type ServerPlugin,
} from "@owneverything/core";
import { tickets } from "./schema.ts";
import { slaState } from "./sla.ts";
import { inWorkspace, slaCondition } from "./store.ts";

type Page = z.infer<typeof TicketSearchPage>;
type Row = Page["rows"][number];

/** What a model needs to answer a question about a ticket, or to pick one to act on. */
const CONCISE = [
  "id",
  "version",
  "subject",
  "status",
  "statusCategory",
  "priority",
  "queue",
  "assigneeName",
  "companyName",
  "updatedAt",
  "slaState",
  "resolutionDueAt",
] as const satisfies readonly (keyof Row)[];

/**
 * A concise row holds the fields above and leaves out any that are null; a
 * detailed row is the action's own row. One schema describes both.
 */
const AgentTicketPage = TicketSearchPage.extend({
  rows: TicketSearchRow.partial()
    .required({ id: true, version: true, subject: true })
    .array(),
});

/** Tickets as an AI client reads them over MCP (ADR 0076). */
export const ticketSearchForAgents: AgentPresentation<unknown, Page> = {
  output: AgentTicketPage,
  present(page, { detail }) {
    if (detail === "detailed") return page;
    return {
      ...page,
      rows: page.rows.map((row) =>
        Object.fromEntries(
          CONCISE.map((key) => [key, row[key]] as const).filter(
            ([, value]) => value !== null,
          ),
        ),
      ),
    };
  },
};

export function installTicketSearch({
  actions,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("support", {
    name: "support.ticket.search",
    description:
      "Find tickets by words in the subject or description, status, priority, queue, assignment, SLA state, company or project, most recently changed first. Returns a page of tickets with the assignee's and company's names and the SLA state, the total that match, and nextOffset for the next page. Read one ticket in full, with its policy and SLA targets, with support.ticket.get.",
    permission: "support:read",
    mutation: false,
    riskTier: "read",
    agent: ticketSearchForAgents,
    input: SearchTickets,
    output: TicketSearchPage,
    handler: async (input, ctx) => {
      if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
      if (input.assignment === "mine" && ctx.actor.kind !== "user")
        throw new ActionError(
          "FORBIDDEN",
          "My tickets requires a current workspace member",
        );
      const now = new Date();
      const query = input.query?.replace(/[\\%_]/g, "\\$&");
      const where = and(
        inWorkspace(ctx),
        input.status ? eq(tickets.status, input.status) : undefined,
        input.statusCategory
          ? eq(tickets.statusCategory, input.statusCategory)
          : undefined,
        input.sla ? slaCondition(input.sla, now) : undefined,
        input.priority ? eq(tickets.priority, input.priority) : undefined,
        input.assignment === "mine"
          ? eq(tickets.assigneeId, ctx.actor.id)
          : undefined,
        input.assignment === "unassigned"
          ? isNull(tickets.assigneeId)
          : undefined,
        input.queue ? eq(tickets.queue, input.queue) : undefined,
        input.companyId ? eq(tickets.companyId, input.companyId) : undefined,
        input.projectId ? eq(tickets.projectId, input.projectId) : undefined,
        query
          ? or(
              ilike(tickets.subject, `%${query}%`),
              ilike(tickets.description, `%${query}%`),
            )
          : undefined,
      );
      const [counted] = await ctx.tx
        .select({ total: sql<number>`count(*)`.mapWith(Number) })
        .from(tickets)
        .where(where);
      const total = counted?.total ?? 0;
      const rows = await ctx.tx
        .select()
        .from(tickets)
        .where(where)
        .orderBy(
          desc(input.sort === "created" ? tickets.createdAt : tickets.updatedAt),
          // Tickets changed in the same instant keep one order across pages.
          desc(tickets.id),
        )
        .limit(input.limit)
        .offset(input.offset);
      const assignees = new Map(
        (
          await workspaceMemberNames(ctx.tx, ctx.organizationId, [
            ...new Set(
              rows.map((row) => row.assigneeId).filter((id): id is string => !!id),
            ),
          ])
        ).map((member) => [member.id, member.name]),
      );
      const companyIds = [
        ...new Set(
          rows.map((row) => row.companyId).filter((id): id is string => !!id),
        ),
      ];
      // A ticket names its company only to a caller who may read companies.
      const named =
        companyIds.length && ctx.permissions.includes("customer:read")
          ? await ctx.tx
              .select({ id: companies.id, name: companies.name })
              .from(companies)
              .where(
                and(
                  eq(companies.organizationId, ctx.organizationId),
                  inArray(companies.id, companyIds),
                ),
              )
          : [];
      const companyNames = new Map(named.map((company) => [company.id, company.name]));
      const end = input.offset + rows.length;
      return {
        rows: rows.map((row) => ({
          id: row.id,
          version: row.version,
          subject: row.subject,
          description: row.description,
          status: row.status,
          statusCategory: row.statusCategory,
          priority: row.priority,
          queue: row.queue,
          assigneeId: row.assigneeId,
          assigneeName: row.assigneeId
            ? (assignees.get(row.assigneeId) ?? null)
            : null,
          companyId: row.companyId,
          companyName: row.companyId
            ? (companyNames.get(row.companyId) ?? null)
            : null,
          projectId: row.projectId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          slaState: slaState(
            {
              statusCategory: row.statusCategory,
              sla: {
                policy: row.slaPolicy ?? null,
                firstResponseDueAt: row.firstResponseDueAt,
                resolutionDueAt: row.resolutionDueAt,
                firstRespondedAt: row.firstRespondedAt,
                pausedAt: row.slaPausedAt,
                firstResponseBreachedAt: row.firstResponseBreachedAt,
                resolutionBreachedAt: row.resolutionBreachedAt,
              },
            },
            now,
          ),
          firstResponseDueAt: row.firstResponseDueAt,
          resolutionDueAt: row.resolutionDueAt,
          firstRespondedAt: row.firstRespondedAt,
          resolvedAt: row.resolvedAt,
          mergedIntoId: row.mergedIntoId,
        })),
        total,
        nextOffset: end < total ? end : null,
      };
    },
  });
}
