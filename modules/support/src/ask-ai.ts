import { agentPrompt } from "@owneverything/core/prompts";

/**
 * Filing tickets and writing canned replies with a member's own AI client
 * (ADR 0074). The server offers these prompts over MCP and the app copies the
 * same text.
 */
export const createTicketsPrompt = agentPrompt({
  name: "support.createTickets",
  title: "Create support tickets",
  description:
    "Files a ticket for each request you describe or paste; the desk's rules set its priority, queue and assignee.",
  permission: "support:write",
  task: "Create support tickets in OwnEverything.",
  how: "Create each one with support_ticket_create: a subject and a description are enough, because the desk's templates, routing and SLA rules set the rest. When I name a customer, find the company with workspace_company_list and link it. Tell me the tickets you created.",
});

export const writeCannedRepliesPrompt = agentPrompt({
  name: "support.writeCannedReplies",
  title: "Write canned replies",
  description:
    "Drafts and saves reusable replies for the questions your desk answers most.",
  permission: "support:write",
  task: "Write canned replies for the OwnEverything support desk.",
  how: "Read support_cannedReply_list so you don't repeat one, then save each with support_cannedReply_create. Show me the titles you saved.",
});

export const prompts = [createTicketsPrompt, writeCannedRepliesPrompt];

export const ticketExamples = [
  "File a ticket: Northwind cannot export invoices since this morning.",
  "File a ticket for each problem in the email I paste next.",
] as const;

export const cannedReplyExamples = [
  "Write replies for password resets, refund requests and shipping delays.",
  "Write a reply for each question in the FAQ I paste next.",
] as const;
