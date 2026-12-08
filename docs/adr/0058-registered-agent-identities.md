# 0058. Workspace-registered agent identities with explicit grants

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0012, 0020, 0022, 0034, 0039, 0040 and 0044. ADR 0022's
  statement that takeover of a configuration is operator recovery still holds
  for module-managed identities; decision 4 below adds the first explicit
  takeover rule, for registered identities only.

## Context

Remote agent credentials (ADR 0039) are issued for managed identities, and
until now the only ways to create one were module workflows: the onboarding
agent creates `onboarding:<projectId>` with a project, a channel and a space
(ADR 0022), and remote plugins create `remote-plugin:<id>` (ADR 0044). An agent
that runs elsewhere, such as a hosted assistant reacting to chat and source
events, has nothing to do with onboarding. To give it a credential an owner had
to configure an onboarding project for it, which also queued an onboarding
draft, tied its grants to that one project and made its identity disappear
from view when the configuration changed. The operating-loop acceptance proof
had to do exactly that.

ADR 0022 also left two questions open that a long-lived identity makes
pressing: who may take over when the responsible member leaves, and what a
viewer responsible member means. A configuration created by a module has an
owning workflow to answer them; a registered identity does not.

## Options considered

1. **A separate "external agents" module.** It could own a table of agents and
   call `setManagedAgentAccess` like the onboarding module. But modules must
   not depend on each other, every module that checks grants would need to
   know about it, and core credentials would still identify agents by a module
   convention.
2. **A second core identity table.** Clean separation, but ADR 0039
   credentials, ADR 0040 proposal checks, ADR 0034 brief reads and every
   module's `requireManagedAgentGrant` would need a second lookup path, with
   the risk that one of them forgets it.
3. **Registered identities are managed identities.** Core adds a `kind` to the
   existing `managed_agents` row and owner actions over rows of kind
   `registered`. Every existing check keeps working because it already reads
   that table; the grant table gains an access level so registered grants can
   be narrower than module grants.

## Decision

Option 3.

1. **Core owns registered identities.** The core workspace plugin registers
   `workspace.agent.register`, `.update`, `.enable`, `.disable`, `.reassign`,
   `.setGrants`, `.list` and `.get`, guarded by ADR 0039's `agent:manage` and
   callable only by a person with live owner membership. Agent and service
   principals are refused even when they carry the permission, so an identity
   can never administer itself or another identity. A registered identity's ID
   is `agent:<slug>` (lowercase letters, digits and dashes, at most 64
   characters after the prefix), unique per workspace and fixed for life. It
   has a name, a description, a responsible member, an enabled flag and a
   version. Every mutation takes an expected version (except registration),
   writes an ordinary retry receipt and publishes `workspace.agent.changed`
   with the agent ID, version and kind of change only. Registration starts the
   identity enabled with no grants and no credential.
2. **Same row, same checks.** A registered identity is a `managed_agents` row
   with `kind = 'registered'`; module identities have `kind = 'module'`, the
   default for existing rows. ADR 0039 credentials, ADR 0044 run credentials,
   ADR 0040 Customize proposals and ADR 0034 brief naming therefore work
   unchanged. `setManagedAgentAccess` refuses to overwrite a registered row,
   and the `agent:` prefix keeps registered IDs apart from the generated
   `onboarding:` and `remote-plugin:` IDs, which stay managed by their modules.
3. **Explicit grants, read-only by default.** `workspace.agent.setGrants`
   replaces the identity's grants at its expected version:
   - **projects**, each `read` or `propose`. Read allows the project reads
     Projects already permits managed agents. Propose adds Customize requests
     and task proposals linked to that project (ADR 0040). It never allows
     direct task creation: `managed_agent_grants` gains an `access` column
     (`read`, `propose`, `write`, default `write` for existing module grants),
     and `requireManagedAgentGrant` now takes `true` (write, module grants
     only) or `"propose"` (propose or write). Customize asks for `"propose"`.
   - **channels**, read only. ADR 0020's service-publisher grant is for
     service principals and does not apply to an agent principal, and no
     messaging mutation is agent-invocable (ADR 0039), so a post grant would
     promise something no transport can deliver. `messaging.channel.access`
     reports `write: false` for a read-only agent grant.
   - **document spaces**, read only.
   - **briefs**, a flag meaning "may be named on published Memory briefs and
     read them". Memory refuses to publish a brief naming a registered
     identity without it (`agentMayBeNamedOnBriefs`), and every brief read by
     a registered identity rechecks it (`requireAgentBriefAccess`). Module
     identities keep ADR 0034's rule that being named is enough.

   There are no wildcard grants and no administration grants. The granting
   owner must be able to read each newly added resource now, checked through
   the owning module's public actions (`projects.project.get`,
   `messaging.channel.get`, `documents.space.access`); direct conversations
   cannot be granted, and a resource kind whose module is not installed cannot
   be granted. Each call is then rechecked live by the module's existing
   managed-agent check, which also requires the responsible member's own
   private access, so a grant never reaches further than that member.
4. **Responsible member.** The responsible member must be a current owner or
   editor when the identity is registered or reassigned. Access is derived on
   every call: a registered identity acts only while it is enabled and its
   responsible member is still an owner or editor, so removing the member or
   demoting them to viewer stops its grants and credentials at once, without
   changing the row. Module identities keep ADR 0022's any-member rule. This is
   the first takeover rule: any live owner may call `workspace.agent.reassign`
   with the expected version and a new owner or editor. The receipt records the
   acting owner, and its stored result carries `previousResponsibleUserId`.
   The credential survives reassignment; the browser suggests rotating it.
5. **Credentials and activity.** Issue, rotate and revoke are ADR 0039's
   actions, unchanged; `active` on the identity tells the browser whether
   issuing can succeed. There is no public read of receipts, so per-identity
   activity is limited to the credential's last-used time; calls remain in the
   web process's MCP audit log (ADR 0039 decision 7).
6. **Browser.** The Agents page gains a **Registered agents** tab for owners
   with `agent:manage`: list, register, edit, enable and disable (confirmed),
   responsible-member reassignment (confirmed), a grants editor and the
   credential controls. A newly issued or rotated secret is shown once in a
   panel and is gone after it is dismissed or the page reloads; a retry that
   replays the receipt says the secret is unavailable and suggests rotation.
   The tab is part of the optional Agents module and calls core actions by
   name; a composition without that module can still use the actions through
   `/api/actions`.

## Upgrade contract

Plugin API **0.4.24**, additive. New actions `workspace.agent.*` and event
`workspace.agent.changed`; new core exports `requireAgentBriefAccess` and
`agentMayBeNamedOnBriefs`; `requireManagedAgentGrant` accepts `"propose"` in
addition to booleans, and `requireManagedAgent` returns `kind` and `briefs` as
well. No existing action changes its permission, mutation flag or input. The
core migration adds columns with defaults, so existing onboarding and
remote-plugin identities and grants behave exactly as before. Run
`pnpm crm migrate`.

## Consequences

An owner can register an agent, grant it a project and briefs, and issue it a
credential without configuring onboarding, and the operating-loop proof now
does exactly that. Registered and module identities share one table and one
set of checks, so a check added for one protects both.

Registered grants are deliberately narrower than ADR 0022's module grants: no
direct task creation, posting or page creation. An agent that needs to change
records proposes through Customize and a person applies. Posting to a channel
as an agent, linked tickets, per-credential grants beyond the identity's,
expiry choices in the browser and a browser activity list from receipts are
not provided. Reassignment does not move private resource access: if the new
responsible member cannot read a granted private resource, that grant is
inert until the owner fixes it. As in ADR 0008, calls already authorized when
an identity is disabled or its responsible member leaves may finish.
