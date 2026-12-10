import type { AutomationCatalog } from "@owneverything/contracts";
import { agentPrompt } from "@owneverything/core/prompts";

/**
 * Building an automation with a member's own AI client (ADRs 0074 and 0075).
 * The server offers this prompt over MCP and the page copies the same text.
 * It only says where to start: what a rule may contain is in the description
 * and input schema of `automations.automation.create`.
 */
export const createAutomationPrompt = agentPrompt({
  name: "automations.createAutomation",
  title: "Create an automation",
  description:
    "Builds one rule from what you describe (when an event happens, run an action) and publishes it.",
  permission: "configuration:publish",
  task: "Create an automation in OwnEverything.",
  how: "Choose the event with automations_event_list and the action with automations_action_search, then publish the rule with automations_automation_create. If I say I want to review it first, create it with enabled false. Tell me in one sentence what it does.",
});

/** Requests a member can start from, with the event and action each one needs. */
const EXAMPLES = [
  {
    request: "When a project is created, add a kickoff task to it.",
    event: "projects.project.created",
    action: "projects.task.create",
  },
  {
    request: "When a deal is won, create an onboarding project for that customer.",
    event: "crm.deal.won",
    action: "projects.project.create",
  },
  {
    request: "When a support SLA is breached, post a message in a channel I choose.",
    event: "support.sla.breached",
    action: "messaging.message.send",
  },
] as const;

/** The example requests this installation can carry out. */
export function automationExamples(catalog: AutomationCatalog): string[] {
  const events = new Set(catalog.events.map((e) => e.type));
  const actions = new Set(catalog.actions.map((a) => a.name));
  return EXAMPLES.filter((e) => events.has(e.event) && actions.has(e.action)).map(
    (e) => e.request,
  );
}
