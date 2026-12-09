import { SearchMemoryEntriesResult } from "@owneverything/contracts";
import type { WebSearchContribution } from "@owneverything/core/web";
import { KIND_LABELS, SCOPE_LABELS } from "./web-shared.ts";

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
        description: `${KIND_LABELS[entry.kind]} · ${entry.scopeLabel ?? SCOPE_LABELS[entry.scopeKind]}${entry.tags.length ? ` · ${entry.tags.join(", ")}` : ""}`.slice(
          0,
          500,
        ),
      })),
      nextCursor: page.nextAfter,
    };
  },
};
