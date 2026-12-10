# 0076. Tools presented for a model: AI defaults, concise results and finders

- **Status:** Accepted
- **Date:** 2026-12-09
- **Extends:** ADR 0039 (HTTP MCP), ADR 0062 (Personal AI Connections), ADR
  0064 (MCP tool names), ADR 0074 (agent-first surfaces). Adds an optional
  `agent` field to action definitions and one action, `support.ticket.search`
  (both additive).

## Context

ADR 0074 measured what an AI client receives and fixed the worst case, the
automations catalog. The same audit showed the general problem: an MCP tool was
the action exactly as the browser calls it.

- `support.ticket.list` returned about 85,000 characters for its default 50
  tickets. Two thirds of every row was the desk's SLA policy, business-hours
  calendar and routing snapshot, the same on each one. Rows came back in ID
  order, as a bare array, so a client could not ask for the latest tickets or
  tell whether more existed.
- `crm.deal.search` already named the company, contact and owner and returned
  a page, but 50 full rows were 36,000 characters.

The published guidance on tool design agrees on what a model needs: a bounded
page by default, names rather than IDs, a concise result unless more is asked
for, and a way to continue. It also agrees that a tool should not be an API
endpoint with a different wrapper.

Three constraints shape the answer. An action's input defaults and output
fields are a published contract (ADR 0014, "Changing the plugin API"): a
smaller default page or a slimmer row is a breaking change for the browser and
for plugins. One action per concept is worth keeping. And whatever is done must
not need a second place to learn what an action does.

## Options considered

1. **Change the actions.** Lower the default page and drop fields. One tool
   and one contract, but breaking for every existing caller, most of which are
   not models and want the full row.
2. **A second action per list for AI callers.** Not breaking, and free to be
   designed well. But it doubles the list surface, and the two drift.
3. **Present the action differently to an AI client.** The action declares
   how it appears as a tool: other defaults, and a smaller result derived from
   its output. The contract everyone else calls does not change, and nothing
   new is registered.

## Decision

Option 3 as the rule, and option 2 only where an action cannot return what a
model needs.

1. **An action may declare an `agent` presentation.** `defaults` are input
   values an AI caller gets when it leaves a field out, such as `limit: 20`.
   `present(output, { detail })` returns what the caller receives in place of
   the action's output, and `output` is the schema of that. They apply to read
   actions. The MCP server applies them for both Personal AI Connections and
   agent credentials; the browser, the CLI, plugins and `/api/actions` see the
   action as before.
2. **The tool says what it does, not what the action does.** A presented
   tool's input schema advertises the AI defaults. When the action declares
   `present`, the tool takes one more argument, `detail`: `"concise"` (the
   default) or `"detailed"`. A concise result holds what most questions need,
   including the record's `id` and `version` so it can be changed without
   another read, and leaves out fields that are null. A detailed result is the
   action's own output.
3. **Presentation is derived from the output alone.** It runs after the
   action, outside its transaction, and cannot read anything. A name a model
   needs must already be in the action's output; adding it there is additive.
4. **A finder where presentation is not enough.** `support.ticket.search` is
   new because the list could not be made to serve: it takes the list's
   filters, orders by most recent change, counts everything that matches, and
   returns each ticket's own facts with the assignee's and company's names and
   the SLA state, without the policy copies. `crm.deal.search` needed no new
   action. Each entity has one way to find it on the Personal AI surface:
   `support.ticket.list` and `crm.deal.list` become `personalAiCallable:
   false`. Their contracts, and what agent credentials may call, do not change.
5. **Output schemas where a tool is shaped.** A presented tool declares its
   result as `outputSchema` and returns it as structured content. Other tools
   declare none. Declaring every read's output was measured first: on a
   default installation it adds about 229,000 characters across 119 tools,
   three quarters again of the tool list, for clients that mostly cannot use
   it yet. A schema is declared only when it is a JSON object, which every MCP
   revision accepts.
6. **Instructions that say where to start.** The server's instructions are
   generated: what the server is, how tools are named, which apps this caller
   has, the tools to start with, how reading and changing work. They stay well
   under the 4,096 characters one client cuts them at, most useful first.
7. **A few tools stay loaded.** An action may set `agent.alwaysLoad`. The
   server marks the tool so a client that defers definitions keeps it, and
   names it under "Start with". Four are marked: `memory.entry.search`,
   `projects.task.search`, `documents.document.search` and
   `workspace.member.list`. The choice follows how a session usually opens,
   not measured use; it is one line per action to change.
8. **Measured, not guessed.** `pnpm test:mcp-surface` checks what a client
   receives against budgets: the tool list, the instructions, each prompt, and
   what every read returns by default on the populated preview workspace. It
   calls no model. ADR 0074's audit was a snapshot; this is the check that
   replaces it. Whether a model completes real tasks with these tools is a
   separate question that needs a model-driven eval, which is not part of this
   decision.

## Consequences

- On the preview workspace the default ticket result goes from 85,000
  characters to 7,000 and the deal result from 36,000 to 6,000. No read tool
  returns more than 20,000 by default.
- The other heavy lists (contacts, companies, projects, audit) can be shaped
  the same way, one `agent` block each. They are not shaped here: several are
  callable by agent credentials today and return a bare array, so a smaller
  default page with no sign of more would hide rows from agents already
  running. Each needs its page to say when there is more first.
- A tool and its action can now differ, in defaults and in what comes back.
  The tool's own schemas are truthful, and `owneverything://actions` shows
  each action's presentation beside its contract. A developer comparing an MCP
  result with `/api/actions` must know this; it is documented with MCP.
- Finders that page by offset can skip or repeat a row when tickets change
  between pages. A model reading a few pages tolerates that; an export should
  use the list.
- Clients that load every definition up front still receive about 270,000
  characters. Offering tools progressively from the server remains undecided.
