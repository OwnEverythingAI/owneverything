import { SearchMemoryEntriesResult } from "@owneverything/contracts";
import type { WebSearchContribution } from "@owneverything/core/web";

export const memoryEntrySearch: WebSearchContribution = {
  key: "entries",
  title: "Business memory",
  permission: "memory:read",
  async search({ query, limit, cursor, actions }) {
    const page = SearchMemoryEntriesResult.parse(
      await actions.execute("memory.entry.search", {
        query,
        status: "active",
        limit,
        ...(cursor ? { after: cursor } : {}),
      }),
    );
    return {
      rows: page.rows.map((entry) => ({
        reference: { module: "memory", type: "entry", id: entry.id },
        title: entry.title,
        description: `${entry.kind} · ${entry.scopeLabel ?? entry.scopeKind}${entry.tags.length ? ` · ${entry.tags.join(", ")}` : ""} · v${entry.version}`.slice(
          0,
          500,
        ),
      })),
      nextCursor: page.nextAfter,
    };
  },
};
