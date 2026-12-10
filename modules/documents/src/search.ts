import { and, eq, gt, ilike, or, sql } from "drizzle-orm";
import {
  DocumentSearchPage,
  DocumentSearchRow,
  SearchDocuments,
} from "@owneverything/contracts";
import {
  requireWorkspaceMember,
  type ActionRegistry,
} from "@owneverything/core";
import { documents, grants, spaces } from "./schema.ts";

export function registerDocumentSearch(actions: ActionRegistry) {
  actions.register("documents", {
    name: "documents.document.search",
    description:
      "Search titles and page text across the current human member's accessible spaces. Results exclude file contents and page bodies. Space grants are applied before pagination.",
    permission: "documents:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    // A member's AI client starts most work here (ADR 0076).
    agent: { alwaysLoad: true },
    input: SearchDocuments,
    output: DocumentSearchPage,
    authorize: async (_input, ctx) => {
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      const query = `%${input.query.replace(/[\\%_]/g, "\\$&")}%`;
      const rows = await ctx.tx
        .select({
          id: documents.id,
          organizationId: documents.organizationId,
          spaceId: documents.spaceId,
          parentId: documents.parentId,
          position: documents.position,
          icon: documents.icon,
          cover: documents.cover,
          title: documents.title,
          folder: documents.folder,
          kind: documents.kind,
          version: documents.version,
          updatedAt: documents.updatedAt,
          companyId: documents.companyId,
          projectId: documents.projectId,
          ticketId: documents.ticketId,
          template: documents.template,
          spaceName: spaces.name,
        })
        .from(documents)
        .innerJoin(
          spaces,
          and(
            eq(spaces.organizationId, documents.organizationId),
            eq(spaces.id, documents.spaceId),
          ),
        )
        .where(
          and(
            eq(documents.organizationId, ctx.organizationId),
            input.after ? gt(documents.id, input.after) : undefined,
            or(ilike(documents.title, query), ilike(documents.body, query)),
            or(
              eq(spaces.visibility, "workspace"),
              eq(spaces.ownerId, ctx.actor.id),
              sql`exists (select 1 from ${grants} where ${grants.organizationId} = ${spaces.organizationId} and ${grants.spaceId} = ${spaces.id} and ${grants.userId} = ${ctx.actor.id})`,
            ),
          ),
        )
        .orderBy(documents.id)
        .limit(input.limit + 1);
      const page = rows
        .slice(0, input.limit)
        .map((row) => DocumentSearchRow.parse(row));
      return {
        rows: page,
        nextCursor: rows.length > input.limit ? page.at(-1)!.id : null,
      };
    },
  });
}
