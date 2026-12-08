# 0014. Core workspace actions over shared entities

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

ADR 0002 says modules interact through shared entities owned by core. Core
owns the `companies` and `contacts` tables (ADR 0007) and the workspace
membership and user tables (ADRs 0008 and 0011), but it exposed no actions
over them. Each module filled the gap itself:

- Projects, Support, Documents and Messaging each registered their own
  "list companies" and/or "list workspace members" action
  (`projects.company.list`, `projects.member.list`, `support.company.list`,
  `support.member.list`, `documents.member.list`, `messaging.member.list`, and
  the company branch of `documents.link.list`). Each had its own permission,
  page size and membership rules.
- Those modules imported `memberships` and `user` from `@owneverything/core/auth`
  and queried core's authentication schema directly, so a change to that
  schema could break every module.
- The permission names that guard shared companies and people
  (`customer:read`, `customer:write`, `person:read`, `person:write`) were
  declared only by the CRM manifest. Documents checked `customer:read` even
  though CRM was optional, so the meaning of a permission seemed to depend on
  an optional module.

Customer plugins that need a company or member picker would have had to copy
one of these actions or depend on a module.

## Options considered

1. **Keep the per-module duplicates.** No breaking change, but every new
   module adds another copy, permissions stay inconsistent, and modules keep
   reaching into authentication tables.
2. **Core helpers only.** Export membership and directory functions from
   `@owneverything/core` and let modules keep their own list actions. Removes
   the schema coupling, but agents, the browser and customer plugins still see
   several equivalent actions with different permissions.
3. **A core `workspace` plugin with actions, plus small helpers.** Core
   registers `workspace.*` actions through the same `ServerPlugin` contract as
   every module, owns the shared-entity permission names, and exports
   membership helpers for checks inside a module's own transaction.

## Decision

Option 3.

- Core ships a `workspace` server plugin (`@owneverything/core/workspace`; its
  browser-safe manifest is `@owneverything/core/workspace-manifest`). It
  declares `customer:read`, `customer:write`, `person:read`, `person:write` and
  a new `member:read`, and registers:
  - `workspace.company.list` (`customer:read`): `{ id, name }` rows of shared
    companies, ordered and paginated by ID.
  - `workspace.member.list` (`member:read`): `{ id, name }` rows of current
    workspace members, ordered and paginated by user ID.
  Both reject a person who is no longer a member, rechecked inside the action
  transaction. Service and agent principals are trusted by the host that
  grants their permissions.
- Core owns the meaning of the shared-entity permission names. A module that
  registers actions guarded by them, such as CRM's `crm.company.*` and
  `crm.contact.*`, still lists them in its own manifest because the action
  registry requires an owner to declare the permissions of its actions. It
  must not redefine what they mean.
- `@owneverything/core` exports `workspaceRole`, `isWorkspaceMember`,
  `requireWorkspaceMember` and `workspaceMemberNames` for checks a module must
  make inside its own transaction, such as validating an assignee or
  rechecking live membership.
- Modules must not import `@owneverything/core/auth*` or core's
  authentication source. A dependency-cruiser rule
  (`modules-must-not-import-core-auth`) enforces this. Host applications still
  use those subpaths for sessions, operator commands and tests.
- The module copies listed above are removed without aliases. Browser pages
  call `workspace.*` directly. `documents.link.list` keeps its `company` kind,
  served by `workspace.company.list`, and returns no rows when the workspace
  plugin is not installed or the principal lacks `customer:read`.
- The reference host installs `team` and `workspace` before the modules and
  grants `member:read` to owners, editors and viewers in its explicit role map.

## Consequences

- One action and one permission now answer "which companies?" and "who is in
  this workspace?" for modules, agents, the browser and customer plugins.
- Authentication tables can change without editing modules, as long as the
  helpers keep their behavior.
- Showing a company or member picker now needs `customer:read` or
  `member:read` as well as the module's own permission. Hosts that wrote their
  own role map must grant these explicitly.
- Core gains a small, stable API surface that it must maintain: the two list
  actions, their schemas in `@owneverything/contracts` (`WorkspaceCompany`,
  `WorkspaceMember`, `ListWorkspaceCompanies`, `ListWorkspaceMembers`), and the
  membership helpers. Further shared-entity actions (for example a single-record
  `get`) will be added only when a caller needs them.
- `coreSchema` is still exported for host tests and the database client; it is
  not a module API.

## Upgrade contract

This advances the pre-1.0 plugin API from 0.3 to **0.4.0**. Plugins declaring
`^0.3.0` fail composition until reviewed. To upgrade a 0.3 plugin or host:

1. Replace calls to `projects.company.list` or `support.company.list` with
   `workspace.company.list`, and calls to `projects.member.list`,
   `support.member.list`, `documents.member.list` or `messaging.member.list`
   with `workspace.member.list`. Inputs are `{ limit?, after? }`; outputs are
   `{ id, name }` rows. The default page size is 50 and the maximum is 100.
2. Replace the contract `ProjectCompany` with `WorkspaceCompany`. Import
   `WorkspaceMember` from `@owneverything/contracts` as before; it now lives in
   the workspace contract.
3. Replace imports of `memberships` or `user` from `@owneverything/core/auth`
   in plugin code with the helpers from `@owneverything/core`.
4. Install `workspacePlugin` from `@owneverything/core/workspace` before the
   modules in the server composition, and add `member:read` (and
   `customer:read` where pickers are needed) to the host role map and to
   service principals that list members.
5. Overrides of the removed actions must move to the `workspace.*` actions.
   Override plugins must declare the target's permission, as before.

Stored data, migrations and event payloads are unchanged.
