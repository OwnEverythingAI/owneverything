# 0074. Agent-first surfaces: Ask your AI, MCP prompts, and tools an AI client can read

- **Status:** Accepted
- **Date:** 2026-12-09
- **Extends:** ADR 0003 (plugins), ADR 0039 (HTTP MCP), ADR 0062 (Personal AI
  Connections), ADR 0064 (MCP tool names), ADR 0065 (shared UI). Adds an
  optional `prompts` registry to the plugin install context (additive).

## Context

ADR 0062 made a member's own AI client a first-class way to work: it acts with
the member's role over `POST /api/mcp`. In practice that is how most work is
meant to start. The web app did not say so. A member who chose **New
automation** met a blank form of pickers and no hint that describing the rule
to their AI would be quicker, and an AI client that tried met an action surface
built for the browser.

A size audit of the MCP server, signed in as an owner of the populated preview
workspace with every app enabled, measured what a client actually receives:

- `tools/list` held 273 tools in 342,000 characters. About a quarter was
  validation detail a model cannot use: the regular expression that restates
  `format: "uuid"` appeared 457 times across the action contract.
- Four read tools returned more than 25,000 characters when called with no
  arguments. `automations.catalog` returned 186,000: every action in the
  installation with every input property, which the editor's pickers need and
  no model can hold.
- Input that failed validation was answered with `INVALID_INPUT: Check the
  submitted fields`. The browser shows a form; a model sees only that sentence
  and cannot tell which field to correct.

So the question is where the knowledge of how to do something through an AI
client should live, and what an action must look like to be usable there.

## Options considered

1. **In the app only.** A "copy prompt" button whose text carries the whole
   procedure. It works with no server change, but the procedure is long, is
   duplicated per screen, drifts from the tools it describes, and is absent
   when a member simply types the request into their client.
2. **In a plugin or skill per AI client.** The best fit for each client, but
   one package per client to build, version and install, each a copy of
   knowledge the server already has.
3. **In the server.** Tools that explain themselves, short prompts declared by
   the plugins that own the tools and served over MCP, and an app that copies
   the same text. Every client gets it with no install step, and it is
   versioned with the actions it names.

## Decision

Option 3.

1. **Agent prompts.** A plugin registers `AgentPrompt`s through the optional
   `prompts` registry of its install context: a dotted name that starts with
   the plugin's name, a title, a one-sentence description, a permission the
   plugin declares, and `render(request)`. The MCP server offers them as MCP
   prompts on Personal AI Connections only (an Autonomous Agent has nobody to
   choose one), to members who hold the prompt's permission and whose
   workspace has its app enabled. Each takes one optional argument, `request`:
   what the member wants, in their words. Names are underscore-normalized like
   tool names (ADR 0064). A prompt grants nothing: the tools it names still
   check the member's permissions.
2. **A prompt says where to start, not what a tool takes.** What an action
   accepts belongs in its description and input schema, which a client always
   has. A prompt names the task, repeats the request and names the first tools.
   A test over the default composition fails when a prompt names a tool a
   Personal AI Connection cannot call, or grows past 600 characters.
3. **Ask your AI.** `AskAi` in `@owneverything/ui` is the app's side of the
   same prompt: a request field, example requests and **Copy prompt**, which
   copies exactly what the MCP prompt renders. It calls no model and sends
   nothing anywhere. It goes where a member creates something an AI client can
   also create: in full under the empty state of a list, and as one compact
   line above the fields of a short create form. It never appears where the
   action is browser-only, such as adding a mailbox or registering an agent.
   The host tells every block whether the member has an active Personal AI
   Connection and links to the connect view when they do not. In a dialog a
   compact block does not take the initial focus from the form's first field.
4. **Tools an AI client can read.** An action offered to a Personal AI
   Connection returns a bounded result by default: a catalog is searched rather
   than returned whole, and a list has a default page. Where an existing action
   is shaped for an editor, the module adds a purpose-built one and keeps the
   editor's off the AI surface with `personalAiCallable: false`, rather than
   changing a published contract. ADR 0075 applies this to automations.
5. **Lean tool schemas.** The MCP tool list drops a `pattern` that only
   restates the `format` beside it and the safe-integer bounds every JSON
   integer has. Nothing else changes, and the runtime still validates every
   call against the action's own schema. On the audited workspace this cut
   `tools/list` to 266,000 characters with three more tools than before.
6. **Rejected input names its fields.** Over MCP a validation failure lists up
   to eight issues as `path: message`, never a value.

## Consequences

- A member can start from the app, from a client's prompt list or by typing,
  and reaches the same tools. Adding the block to a screen is a prompt
  definition and one element.
- Prompt text is part of each module and must stay true to its tools; the
  composition test guards the names, not the judgement in the sentences.
- The audit is a snapshot, not a guard. Several lists still return a heavy
  default page (`support.ticket.list` about 85,000 characters for 50 tickets,
  the deal lists 32,000 to 36,000). Lowering a default or slimming a row
  changes a published contract and needs its own decision.
- 276 tools is still more than a client that loads every definition up front
  handles well. Offering tools progressively is not decided here.
- Per-client plugins and skills remain possible as thin wrappers over these
  prompts. None is built.
