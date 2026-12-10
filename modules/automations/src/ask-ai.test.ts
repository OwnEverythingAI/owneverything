import assert from "node:assert/strict";
import { test } from "node:test";
import type { AutomationCatalog } from "@owneverything/contracts";
import { automationExamples, createAutomationPrompt } from "./ask-ai.ts";
import { manifest } from "./index.ts";
import { searchCatalogActions } from "./rules.ts";

const action = (name: string, description: string) => ({
  name,
  description,
  permission: "project:write",
  mutation: true,
  properties: [],
});
const catalog: AutomationCatalog = {
  events: [
    { type: "crm.deal.won", fields: [] },
    { type: "projects.project.created", fields: [] },
  ],
  actions: [
    action("projects.project.create", "Create a project and optional initial tasks."),
    action("projects.task.create", "Create a task in an existing workspace project."),
    action("support.ticket.create", "Create a ticket."),
  ],
};

test("the prompt states the request and names tools this module registers", () => {
  const prompt = createAutomationPrompt.render("  When a deal is won, start onboarding.  ");
  assert.match(prompt, /^Create an automation in OwnEverything\.\n\n/);
  assert.match(prompt, /\n\nWhat I want: When a deal is won, start onboarding\.\n\n/);
  // A tool the prompt names must exist, under the name an MCP client sees.
  const tools = new Set(manifest.actions.map((name) => name.replaceAll(".", "_")));
  const named = prompt.match(/automations_[A-Za-z_]+/g) ?? [];
  assert.deepEqual(named, [
    "automations_event_list",
    "automations_action_search",
    "automations_automation_create",
  ]);
  for (const tool of named) assert.ok(tools.has(tool), tool);
  // Short enough to read before pasting: the rule's shape lives in the tool.
  assert.ok(prompt.length < 500, String(prompt.length));
  assert.ok(manifest.permissions.includes(createAutomationPrompt.permission));
});

test("the prompt asks for the request when the member gave none", () => {
  const prompt = createAutomationPrompt.render("   ");
  assert.match(prompt, /Ask me what I want before you start\./);
  assert.doesNotMatch(prompt, /What I want:/);
});

test("examples are offered only when their event and action are installed", () => {
  assert.deepEqual(automationExamples(catalog), [
    "When a project is created, add a kickoff task to it.",
    "When a deal is won, create an onboarding project for that customer.",
  ]);
  assert.deepEqual(
    automationExamples({ events: catalog.events, actions: [] }),
    [],
  );
});

test("an action search holds every word, ranks whole name parts first and counts what the limit cut", () => {
  const actions = [
    action("crm.deal.createTask", "Create a task from a deal."),
    ...catalog.actions,
    { ...action("projects.task.list", "List tasks; create filters with the query."), mutation: false },
  ];
  const found = searchCatalogActions(actions, " Task  CREATE ", 10);
  assert.deepEqual(
    found.actions.map((a) => a.name),
    [
      // Both words are whole parts of the name.
      "projects.task.create",
      // Both are inside one part.
      "crm.deal.createTask",
      // One is a part; the other is only in the description.
      "projects.project.create",
      // A read comes after every action that changes something.
      "projects.task.list",
    ],
  );
  assert.equal(found.total, 4);
  const cut = searchCatalogActions(actions, "create", 1);
  assert.deepEqual(cut.actions.map((a) => a.name), ["projects.project.create"]);
  assert.equal(cut.total, 5);
  assert.deepEqual(searchCatalogActions(actions, "invoice", 10), { actions: [], total: 0 });
});
