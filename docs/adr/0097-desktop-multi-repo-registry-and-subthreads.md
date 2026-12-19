# 0097. Desktop multi-repo workspace registry, honest multi-root context, and explicit subthreads

- **Status:** Accepted
- **Date:** 2026-12-19
- **Extends:** ADR 0002 (Module isolation), ADR 0023 (Capability ports), ADR 0049 (GitHub intake), ADR 0090 (Desktop multi-thread host and durable store), ADR 0091 (Desktop semantic MCP gateway and execution policy), ADR 0094 (Desktop single-rail shell), ADR 0095 (Workspace approval policy)
- **Extends and amends:** ADR 0092 (Desktop capability profiles and code environment boundary), ADR 0096 (Desktop lazy compose, permission pill, and remembered defaults)

## Context

Desktop operators frequently work across multiple repositories while coordinating OwnEverything workspace tasks (Projects, Support, CRM, and GitHub intake). Extending the single-folder environment model in ADR 0092 and ADR 0096 naively introduces several architectural hazards:

1. **Conflating workspace inventory with thread attachment.** Auto-mounting registered repositories onto every new thread breaks ADR 0092's business-first default and leaks local code context into unrelated conversations. Conversely, burying repositories behind a second "Projects" concept would duplicate `modules/projects`.
2. **Unverifiable multi-writable roots and silent capability misrepresentation.** Most local coding runtimes cannot enforce OS-level read-only confinement across arbitrary shell commands when multiple writable roots or reference directories are passed directly as native CLI flags. Advertising "read-only" reference repositories without host-enforced boundaries and honest driver capability flags would misrepresent runtime isolation.
3. **Stale session reuse across environment edits.** Keying `provider_sessions` only on `(providerId, capabilityProfile, environmentKind, cwd)` allows an `A -> B -> A` environment toggle (for example, attaching, removing, and re-attaching reference repositories) to reuse or resume a prior provider session with stale permissions or leaked context.
4. **Device-wide folder grants and incidental record noise.** Storing granted local folders in a single global list leaks filesystem grants across paired workspaces and member principals, while auto-inserting every MCP tool read into `thread_records` causes unrelated project listings to hijack sidebar grouping.
5. **Unbounded agent nesting and GitHub lock-in.** Requiring a separate coordinator thread mode, allowing recursive subthread spawning, or requiring a hosted GitHub App for local Git workflows undermines both safety and local-first operation.

## Options considered

1. **Allow multiple writable roots on a single thread, auto-attach workspace repositories to new threads, and add a dedicated master-coordinator thread type.** Simplifies initial UI state, but produces tangled multi-repo diffs, breaks business-first isolation, and overstates provider sandbox guarantees.
2. **Separate workspace repository registration from per-thread attachment, enforce 0-or-1 primary writable root plus host-mediated read-only reference repositories, bind provider sessions to immutable environment revisions, scope folder grants per `(workspaceConnectionId, memberId)`, and model 1-level subthreads with an optional Lead capability (chosen).** Preserves clean single-repo diffs/PRs, keeps isolation boundaries verifiable and honest, and treats GitHub App integration as an optional workspace enhancement over local-first Git.

## Decision

Option 2.

### 1. Workspace-level repository registry vs. thread attachment

- Repositories and local folders register at the **workspace** level (`workspace_repositories` + per-member `local_repository_checkouts`), never behind a separate desktop-only "Projects" entity. OwnEverything Projects (`modules/projects`) remain the sole Projects concept.
- **Registered vs. attached separation:** Registering a repository makes it selectable in the composer and Environment modal; it never auto-attaches to new threads. `+ New thread` continues to start as `Workspace only` (`business` profile, isolated scratch `cwd`), with explicit one-click selection of the last-used repository set or individual repositories.
- Local folder registration deduplicates clones by `(workspace_connection_id, normalized_remote_url)` (with user confirmation on ambiguous multi-remote repositories) while tracking member-specific local checkouts by `(workspace_connection_id, member_id, canonical_path)`.

### 2. Zero-or-one primary root + host-mediated reference repositories (Amends ADR 0092 & ADR 0096)

- A worker thread attaches **at most one** primary writable root (`granted-folder` or `git-worktree`) and `0..N` **reference** (`ro`) repositories. Multi-repo writes happen through explicit child subthreads (`1` repository, `1` worktree, `1` clean diff/PR per child), never via multiple writable roots on one thread.
- **Zero-primary + reference thread profile (amends ADR 0092 / ADR 0096):** When a thread attaches `0` primary roots and `1..N` reference repositories, it deterministically resolves to `("granted-folder", "folder-read", "standard")` with `environmentConfig.zeroPrimary = true`. Its process `cwd` is an isolated per-thread scratch directory (exempt from `grantedFolders` membership), while **every** attached reference root is strictly validated against workspace-scoped folder grants (`assertGrantedWorkingDir`). Profiles with `zeroPrimary === true` and zero reference roots fail closed (`INVALID_ENVIRONMENT`). Direct API drivers without a local filesystem runtime (`byok`) remain `supportedProfiles: ["business"]` and fail closed (`UNSUPPORTED_PROFILE`) when local primary or reference roots are requested.
- **Honest per-driver multi-root capabilities:** `DriverCapabilities` declares `supportsReferenceRepos`, `maxWritableRoots`, `referenceIsolation` (`"host-mediated" | "none"`), and `shellSandboxEnforced`. Reference repositories are exposed strictly through bounded host-mediated MCP tools (`oe_ref_list_files`, `oe_ref_read_file`, `oe_ref_search`) enforced on the loopback `SemanticMcpGateway` against `realpathSync`-verified reference roots and `.git/` exclusions—never by expanding native CLI directory allowlists (`additionalDirectories` or multi-root CLI flags). Where a runtime's `code-execution` shell executes under the local OS user account (`shellSandboxEnforced === false`), the UI surfaces an explicit honesty notice stating that read-only applies to file tools rather than OS-level shell sandboxing.

### 3. Immutable `environment_revision_id` and session isolation

- Every thread environment creation or mutation appends an immutable snapshot in `thread_environment_revisions` + `thread_environment_roots` with a strictly monotonic `revision_number` per thread and updates `threads.active_environment_revision_id`.
- `ProviderSession` records `environmentRevisionId`. Both live session reuse and durable session resume require non-null equality `session.environmentRevisionId === thread.activeEnvironmentRevisionId`, alongside provider, profile, environment kind, `cwd`, and workspace/member generation checks. Any `A -> B -> A` environment change mints a new revision and retires active sessions, preventing stale session reuse.
- When an environment change removes or downgrades repository access, resume summaries redact or omit prior code/file excerpts from removed repositories. Grant revocation validates all roots in the active revision (primary and every reference root), aborting active turns and closing affected sessions.

### 4. Workspace-scoped folder grants and explicit `thread_records.link_role`

- Rust `DesktopConfig` stores `scoped_granted_folders` keyed by `(workspace_connection_id, member_id, path)`. Sidecar `ThreadHost` and scheduled/agent runners enforce grants strictly per `(workspaceConnectionId, memberId)` (never leaking device-wide across workspaces or member principals). Legacy unscoped `granted_folders` entries are retained only for read compatibility and explicit user adoption.
- `thread_records` carries `link_role` (`'primary' | 'linked' | 'referenced'`). Gateway tool auto-extraction writes `'referenced'` without downgrading existing `'primary'` or `'linked'` rows; sidebar Project grouping uses only `'primary'` and `'linked'` records.

### 5. One-level explicit subthreads, optional Lead capability, and local-first GitHub

- Any thread may spawn **1-level** nested child subthreads (`parent_thread_id`; spawning grandchildren is rejected). Child creation uses a dedicated `thread.spawnChild` / `thread.spawnBatch` path that never clears `compose_drafts` or mutates `workspace_composer_defaults`, requires explicit confirmation (`confirmEscalation: true` / batch confirmation gate), and never inherits `full-access` into child or batch spawns.
- **Lead** is an optional boolean thread capability (`is_lead`) paired with resolution lifecycle (`open | resolved | reopened`) and structured child outcome summaries (`child_outcome_json`), not a separate mode enum. Attention badges and `Needs you` counts strictly de-duplicate per thread (a parent's own attention count never double-counts child pending states). Archiving a parent archives only the parent and retains child threads and child `git-worktree` directories per ADR 0092.
- **Local-first Git with optional Workspace GitHub App:** Local Git repositories and the optional local `gh` CLI work completely offline and without server secrets. When paired with a cloud or self-hosted workspace that enables `modules/github`, workspace owners may optionally connect a server-hosted GitHub App (`github_installations` + `ScmClient` adapter) for repository matching and PR/CI status sync. Desktop never embeds GitHub App private keys or receives server installation tokens.

## Consequences

- Multi-repository coordination remains clean and auditable: each writable change stays isolated in one child thread and one repository/worktree, while cross-repo research uses bounded, host-mediated read-only reference tools.
- `environment_revision_id` eliminates subtle permission/context carry-over bugs across environment edits and `A -> B -> A` toggles.
- Workspace-scoped folder grants and `link_role` boundaries prevent cross-workspace filesystem leakage and sidebar clutter.
- Maintaining immutable revision tables, host-mediated reference tools, and forward-only SQLite migrations adds schema surface area in the desktop sidecar, bounded by strict capability declarations and single-level subthread limits.
