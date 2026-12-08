import { DocumentSearchPage } from "@owneverything/contracts";
import type { WebSearchContribution } from "@owneverything/core/web";

export const documentSearch: WebSearchContribution = {
  key: "documents",
  title: "Documents",
  permission: "documents:read",
  async search({ query, limit, cursor, actions }) {
    const page = DocumentSearchPage.parse(
      await actions.execute("documents.document.search", {
        query,
        limit,
        ...(cursor ? { after: cursor } : {}),
      }),
    );
    return {
      rows: page.rows.map((document) => ({
        reference: { module: "documents", type: "document", id: document.id },
        title: document.title,
        description:
          `${document.spaceName}${document.folder ? ` / ${document.folder}` : ""} · ${document.kind} · Revision ${document.version}`.slice(
            0,
            500,
          ),
      })),
      nextCursor: page.nextCursor,
    };
  },
};
