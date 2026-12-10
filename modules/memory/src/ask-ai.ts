import { agentPrompt, type AgentPrompt } from "@owneverything/core/prompts";

/**
 * Filling shared memory with a member's own AI client (ADR 0074). The server
 * offers these prompts over MCP and the app copies the same text.
 */
export const addEntriesPrompt = agentPrompt({
  name: "memory.addEntries",
  title: "Add to shared memory",
  description:
    "Saves what you tell it or paste as facts, decisions, playbooks and learnings the whole team and its agents can use.",
  permission: "memory:write",
  task: "Add to OwnEverything shared memory.",
  how: "Search with memory_entry_search first, and update an entry with memory_entry_update rather than duplicating it. Save each new fact, decision, playbook or learning with memory_entry_create. Tell me what you saved.",
});

const INTERVIEW =
  "Interview me one question at a time about our business: what we offer, pricing, target customers, voice and guardrails, and current priorities. As we confirm each answer, save it to OwnEverything shared memory as a fact, decision or playbook with memory_entry_create.";

/** The AI asks the questions; the member only answers. */
export const interviewPrompt: AgentPrompt = {
  name: "memory.interview",
  title: "Interview me for shared memory",
  description:
    "Asks about your business one question at a time and saves each confirmed answer to shared memory.",
  permission: "memory:write",
  render(request) {
    const focus = request.trim();
    return focus ? `${INTERVIEW}\n\nStart with: ${focus}` : INTERVIEW;
  },
};

export const prompts = [addEntriesPrompt, interviewPrompt];

export const entryExamples = [
  "Save our refund policy: a full refund within 30 days, no questions asked.",
  "Save the pricing and discount rules I paste next.",
] as const;
