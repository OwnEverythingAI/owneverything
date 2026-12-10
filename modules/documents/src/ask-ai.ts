import { agentPrompt } from "@owneverything/core/prompts";

/**
 * Writing pages with a member's own AI client (ADR 0074). The server offers
 * this prompt over MCP and the app copies the same text.
 */
export const writePagePrompt = agentPrompt({
  name: "documents.writePage",
  title: "Write a page",
  description:
    "Drafts a page from what you describe or paste and saves it in a space you can write to.",
  permission: "documents:write",
  task: "Write a page in OwnEverything Documents.",
  how: "Choose the space with documents_space_list, and check documents_document_search for a page that already covers it. Create the page with documents_document_create; its content is Markdown. Tell me its title and space.",
});

export const prompts = [writePagePrompt];

export const pageExamples = [
  "Write an onboarding checklist for a new support hire.",
  "Turn the meeting notes I paste next into a decision record.",
] as const;
