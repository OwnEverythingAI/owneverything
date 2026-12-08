import { and, eq, gt, inArray } from "drizzle-orm";
import {
  DocumentBacklink,
  DocumentBacklinkPage,
  ListDocumentBacklinks,
} from "@owneverything/contracts";
import type { ActionRegistry } from "@owneverything/core";
import { member, readableSpace } from "./access.ts";
import { documents, references, spaces } from "./schema.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerBacklinks(actions: ActionRegistry) {
  actions.register("documents", {
    name: "documents.backlink.list",
    description:
      "List documents whose current page text links to a record or document. Only documents the current member can read are returned, filtered before pagination; the target record itself is not read.",
    permission: "documents:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListDocumentBacklinks,
    output: DocumentBacklinkPage,
    authorize: async (_i, c) => {
      await member(c);
    },
    handler: async (i, c) => {
      const ids = i.target.ids.map((id) => (uuid.test(id) ? id.toLowerCase() : id));
      const rows = await c.tx
        .selectDistinct({
          id: documents.id,
          spaceId: documents.spaceId,
          spaceName: spaces.name,
          title: documents.title,
          folder: documents.folder,
          kind: documents.kind,
          version: documents.version,
          updatedAt: documents.updatedAt,
        })
        .from(references)
        .innerJoin(
          documents,
          and(
            eq(documents.organizationId, references.organizationId),
            eq(documents.id, references.documentId),
          ),
        )
        .innerJoin(
          spaces,
          and(
            eq(spaces.organizationId, documents.organizationId),
            eq(spaces.id, documents.spaceId),
          ),
        )
        .where(
          and(
            eq(references.organizationId, c.organizationId),
            eq(references.targetModule, i.target.module),
            eq(references.targetType, i.target.type),
            inArray(references.targetId, ids),
            i.after ? gt(documents.id, i.after) : undefined,
            readableSpace(c.actor.id),
          ),
        )
        .orderBy(documents.id)
        .limit(i.limit + 1);
      const page = rows.slice(0, i.limit).map((row) => DocumentBacklink.parse(row));
      return {
        rows: page,
        nextCursor: rows.length > i.limit ? page.at(-1)!.id : null,
      };
    },
  });
}
