import type { WebSearchContribution } from "@owneverything/core/web";
import {
  readPermission,
  recordName,
  searchSchemas,
  titles,
} from "./web-data.ts";

export const crmSearch: WebSearchContribution[] = (
  ["company", "contact", "deal"] as const
).map((entity) => ({
  key: entity,
  title: titles[entity],
  permission: readPermission[entity],
  async search({ query, limit, cursor, actions }) {
    const page = searchSchemas[entity].parse(
      await actions.execute(`crm.${entity}.search`, {
        query,
        limit,
        ...(cursor ? { after: cursor } : {}),
      }),
    );
    return {
      rows: page.rows.map((row) => ({
        reference: { module: "crm", type: entity, id: row.id },
        title: recordName(row),
        description: [
          "companyName" in row ? row.companyName : "",
          "stage" in row
            ? row.stage
            : "email" in row
              ? row.email
              : "Company record",
        ]
          .filter(Boolean)
          .join(" · ")
          .slice(0, 500),
      })),
      nextCursor: page.nextCursor,
    };
  },
}));
