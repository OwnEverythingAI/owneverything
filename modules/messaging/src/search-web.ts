import {
  WorkspaceMessageCursor,
  WorkspaceMessageResults,
} from "@owneverything/contracts";
import {
  formatDateTime,
  type WebSearchContribution,
} from "@owneverything/core/web";

export const messageSearch: WebSearchContribution = {
  key: "messages",
  title: "Messages",
  permission: "messaging:read",
  async search({ query, limit, cursor, actions }) {
    const page = WorkspaceMessageResults.parse(
      await actions.execute("messaging.message.searchWorkspace", {
        query,
        limit,
        ...(cursor
          ? { cursor: WorkspaceMessageCursor.parse(JSON.parse(cursor)) }
          : {}),
      }),
    );
    return {
      rows: page.rows.map((row) => ({
        reference: { module: "messaging", type: "message", id: row.id },
        title: row.excerpt.slice(0, 200),
        description:
          `${row.channelName} · ${row.authorName} · ${formatDateTime(row.createdAt)}${row.parentId ? " · Thread reply" : ""}`.slice(
            0,
            500,
          ),
      })),
      nextCursor: page.nextCursor ? JSON.stringify(page.nextCursor) : null,
    };
  },
};
