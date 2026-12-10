import { agentPrompt } from "@owneverything/core/prompts";

/**
 * Adding CRM records with a member's own AI client (ADR 0074). The server
 * offers this prompt over MCP and the app copies the same text.
 */
export const addRecordsPrompt = agentPrompt({
  name: "crm.addRecords",
  title: "Add CRM records",
  description:
    "Adds the companies, contacts and deals you describe or paste, without duplicating ones you already have.",
  permission: "customer:write",
  task: "Add companies, contacts or deals to the OwnEverything CRM.",
  how: "Search first with crm_company_search and crm_contact_search so you don't duplicate a record, then create with crm_company_create, crm_contact_create and crm_deal_create. A deal belongs to a company; crm_pipeline_get lists the stages. Tell me what you added.",
});

export const prompts = [addRecordsPrompt];

/** A request to start from for each kind of record, shown where one is created. */
export const recordExamples: Record<
  "company" | "contact" | "deal",
  readonly string[]
> = {
  company: [
    "Add Northwind Logistics (northwind.example), a 50-person freight company in Denver.",
    "Add every company in the list I paste next.",
  ],
  contact: [
    "Add Dana Reyes, operations lead at Northwind Logistics, dana@northwind.example.",
    "Add the people in the email thread I paste next, with their companies.",
  ],
  deal: [
    "Add a $20,000 deal for Northwind Logistics, expected to close on March 31.",
    "Add a deal for each company I list, in the first stage.",
  ],
};
