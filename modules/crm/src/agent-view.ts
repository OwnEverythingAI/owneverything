import type { z } from "zod";
import { DealSearchPage, DealSearchRow } from "@owneverything/contracts";
import type { AgentPresentation } from "@owneverything/core";

/**
 * Deals as an AI client reads them over MCP (ADR 0076). The browser's contract
 * for `crm.deal.search` does not change: this only shapes the tool.
 */
type Page = z.infer<typeof DealSearchPage>;
type Row = Page["rows"][number];

/** What a model needs to answer a question about a deal, or to pick one to act on. */
const CONCISE = [
  "id",
  // `crm.deal.update` takes it as `expectedVersion`.
  "version",
  "name",
  "companyName",
  "contactName",
  "ownerName",
  "stageKey",
  "stageCategory",
  "valueMinor",
  "currency",
  "expectedCloseDate",
  "probability",
] as const satisfies readonly (keyof Row)[];

/**
 * A concise row holds the fields above and leaves out any that are null; a
 * detailed row is the action's own row. One schema describes both.
 */
export const AgentDealPage = DealSearchPage.extend({
  rows: DealSearchRow.partial()
    .required({ id: true, version: true, name: true })
    .array(),
});

export const dealSearchForAgents: AgentPresentation<unknown, Page> = {
  defaults: { limit: 20 },
  output: AgentDealPage,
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
