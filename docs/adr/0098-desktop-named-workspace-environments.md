# 0098. Desktop named workspace environments and inline environment selection

- **Status:** Accepted
- **Date:** 2026-12-20
- **Extends:** ADR 0090 (Desktop multi-thread host and durable store), ADR 0091 (Desktop semantic MCP gateway and execution policy), ADR 0092 (Desktop capability profiles and code environment boundary), ADR 0096 (Desktop lazy compose, permission pill, and remembered defaults), ADR 0097 (Desktop multi-repo workspace registry, honest multi-root context, and explicit subthreads)

## Context

ADR 0097 introduced a workspace-level repository registry (`workspace_repositories`), immutable `thread_environment_revisions`, and host-mediated read-only reference repositories. Dogfooding revealed two gaps in how users and automations actually work with these capabilities:

1. **Per-thread environment assembly creates mental overhead.** Naming the default `"Workspace only"` alongside `"Workspace repos & folders"` forced users to open a two-card modal and manually re-select primary and reference repositories whenever they wanted to code or switch contexts. Conversely, automatically granting every thread read-only access to all local repositories breaks trust and adds noise for pure business threads (finance, support, executive updates) and unattended automations.
2. **Threads, Projects, and Automations lack a shared reusable environment target.** Paired scheduled automations (`device_execution_grants`) still bind to raw `working_dir` paths rather than a named access profile, OwnEverything Projects cannot express an optional default working environment, and there is no clean seam to swap local runtimes (`scratch`, `local-folder`, `git-worktree`) for future container or cloud-sandbox runtimes without rewriting consumers.

## Options considered

1. **Always-on read-only local repository access for every thread in a workspace.** Removes upfront selection, but exposes local source repositories to unrelated business, support, and billing conversations, risks pulling stale local code into business answers, and fails to model strict boundaries for unattended automations.
2. **Named Workspace Environments with built-in business default, auto-available single-repository environments, an `environment_id` binding seam across Threads/Projects/Automations, and a lightweight inline Environment picker (chosen).** Keeps business threads strictly isolated by default, eliminates the two-card modal for everyday switching, and establishes a durable reusable abstraction extensible to containers and cloud sandboxes.

## Decision

Option 2.

### 1. First-class `WorkspaceEnvironment` definitions (`workspace_environments`)

Forward-only SQLite migration `v18` adds `workspace_environments` scoped strictly per `(workspace_connection_id, member_id)`:

- Each saved environment records `id`, `name`, optional `description`, `runtime_kind` (`'scratch' | 'local-folder' | 'git-worktree'`; future ADRs may add `'container'` or `'cloud-sandbox'` without altering consumer tables), optional `primary_repository_id`, `reference_repository_ids_json`, `default_local_approval_mode` (`'standard' | 'accept-edits'`, never `'full-access'`), `max_local_approval_mode` (`'standard' | 'accept-edits' | 'full-access'`), optional `workspace_authority_json`, and `archived_at`.
- `env.list` returns a unified list of `ResolvedWorkspaceEnvironment` entries for the active `(workspaceConnectionId, memberId)`:
  1. **Built-in Business Data Only (`builtin:workspace-only`):** `runtimeKind: "scratch"`, `maxLocalApprovalMode: "standard"`, zero local filesystem or shell access. Always present, cannot be archived, and remains the default for new threads.
  2. **Custom Saved Environments (`env_<id>`):** User-defined single-repo, multi-repo (1 primary + N read-only reference repos), or read-only inspection (0 primary + N read-only reference repos) environments.
  3. **Auto-available Repository Environments (`repo:<repositoryId>`):** Every active registered workspace repository automatically surfaces as a one-click environment (`git-worktree` for Git repos, `local-folder` for plain folders) so users never have to create an environment manually just to start coding in a repository.

### 2. Immutability, approval ceilings, and principal isolation

- Applying a named environment to a thread still validates every referenced checkout through ADR 0097's workspace-scoped folder grants, pinned directory identities, and immutable `thread_environment_revisions` / `thread_environment_roots` pipeline.
- **Editing or archiving a saved environment never mutates existing `thread_environment_revisions` or running `provider_sessions`.** Threads retain the exact immutable revision snapshot created when they selected or updated their environment.
- `default_local_approval_mode` never persists `'full-access'` (preserving ADR 0096). When an environment sets `max_local_approval_mode` (for example `'standard'` on a read-only inspection environment), both the composer and `ThreadHost` clamp requested local approval modes to that ceiling and fail closed if exceeded.
- Custom environment definitions and project defaults are strictly scoped by `(workspace_connection_id, member_id)` and cleared on unpair/principal purge.

### 3. Shared `environment_id` binding seam across Threads, Projects, and Automations

Migration `v18` adds the minimal durable wiring across all three consumers without overbuilding containers or server-side IAM:

- **Threads:** `thread_environment_revisions.environment_id` records which environment produced each revision, and `DraftEnvironmentSelection.environmentId` carries the selected environment through lazy compose drafts and remembered defaults.
- **Projects:** `project_default_environments (workspace_connection_id, member_id, project_record_id, environment_id)` stores optional per-OwnEverything-Project default environments (`env.projectDefault.list` / `env.projectDefault.set`), keeping project bindings completely opt-in while reserving a clean upgrade path to workspace-level storage later.
- **Automations:** `device_execution_grants.environment_id` allows paired scheduled automation grants (`deviceGrant.grant`) to reference an explicit workspace environment ID alongside the validated `working_dir`, preserving full backward compatibility for existing grants where `environment_id` is `NULL`.

### 4. Lightweight inline Environment picker UI

- Under the thread composer, the `"Workspace only"` modal trigger becomes a lightweight inline **Environment picker** popover showing the built-in **Business data only** environment, saved custom **Environments**, and auto-available **Repositories** in plain English—eliminating internal labels (`Resolves to business · workspace-only.`) and removing the two-card modal from common single-click switches.
- Selecting a code environment reveals inline **Worktree / Local checkout** and **Permission** pills right under the composer. Advanced multi-repo editing and **"Save as named environment"** remain available via `"Customize / New environment…"` and **Settings → Repos & folders**.

## Consequences

- Business, support, and executive threads remain cleanly isolated from local source code by default, while switching a thread to a repository or multi-repo environment takes one click from the inline composer strip.
- Named environments establish a single reusable contract across Threads, Projects, and Automations, making future container or cloud-sandbox execution backends additive changes to `runtime_kind` rather than cross-cutting rewrites.
- Adding `workspace_environments` and `project_default_environments` introduces six allowlisted desktop RPC methods (`env.list`, `env.create`, `env.update`, `env.archive`, `env.projectDefault.list`, `env.projectDefault.set`) and SQLite migration `v18`, all confined to `apps/desktop` with zero breaking changes to existing web or module contracts.

## Addendum (2026-12-22): Project Default Consent, Dismissals, and Unattended Automation Enforcement

1. **Strict unattended approval ceiling (`accept-edits` max):** Unattended scheduled jobs and paired agent runs resolve their bound environment's `max_local_approval_mode` through `clampUnattendedApprovalMode`, capping unattended local approval strictly at `'accept-edits'` (never `'full-access'`, preserving ADR 0096's interactive-only full-access invariant) and applying `workspace_authority_json` strictly as a narrowing override on top of `UNATTENDED_AUTHORITY`.
2. **Fail-closed automation enforcement & `referenceOnly` isolation:** When a `device_execution_grants` row binds an `environment_id`, `PairedRunner` resolves and verifies the active environment, primary checkout containment, pinned directory identities (`principal_grant_pins`), and reference checkouts before executing scripts, CLI steps, agent runs, pipeline `action` entry points, or checkpoint resumes (prior to `workspace.approval.claimResume`). If the bound environment is archived, deleted, or missing a valid checkout, execution fails closed with no fallback to raw `working_dir` or `grantedFolders[0]`. Built-in `builtin:workspace-only` and `0-primary` read-only environments run in an isolated scratch `cwd` and reject raw script execution or explicit writable `workingDir` paths; scheduled CLI runs without an `oe_run_` token attach read-only reference repositories through a `referenceOnly` `SemanticMcpGateway` session exposing only `oe_ref_*` tools. Legacy grants with `environment_id IS NULL` remain backward-compatible.
3. **Zero-config project defaults & durable dismissals (SQLite `v19`):** Project defaults remain opt-in and learned through explicit inline `Remember` / `Update` consent rather than silent auto-save. Forward-only migration `v19` adds `project_default_dismissals (workspace_connection_id, member_id, project_record_id, dismissed_at)` (`env.projectDefaultDismissal.list` / `.set`) and `compose_drafts.{linked_records_json, from_project_default}` so pre-linked project drafts survive restart and explicit project-default sends avoid redundant confirmation modals for non-`full-access` runs.
