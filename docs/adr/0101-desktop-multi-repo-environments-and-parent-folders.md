# 0101. Desktop multi-repo environments, parent-folder discovery, and coordinated worktree bundles

- **Status:** Accepted
- **Date:** 2026-12-23
- **Supersedes:** ADR 0097 §2 (single-writable-root cap on a single thread)
- **Extends and amends:** ADR 0092 (Desktop capability profiles and code environment boundary), ADR 0096 (Desktop lazy compose, permission pill, and remembered defaults), ADR 0097 (Desktop multi-repo workspace registry, honest multi-root context, and explicit subthreads), ADR 0098 (Desktop named workspace environments and inline environment selection)

## Context

Teams commonly organize related services, apps, and websites across multiple sibling Git repositories (for example, a workspace directory containing core, cloud, and website repositories). ADR 0097 restricted each thread to at most one primary writable repository and routed cross-repo edits exclusively through child subthreads. In practice:

1. **Coordinated multi-repo edits on one thread are a primary developer workflow.** Switching repositories or spawning child subthreads for tightly coupled schema, API, and frontend changes adds unnecessary friction when an operator wants a single conversation to inspect and edit all related repositories together.
2. **Parent-folder layouts are already common on disk.** Opening a non-Git parent directory containing nested Git repositories works naturally as a single working directory, but Desktop previously treated it as an opaque plain folder with no Git inspection or Changes UI for its nested repositories.
3. **Conflating environment definitions, consent, immutable revisions, and worktree resources breaks safety and recovery.** Naive multi-root support introduces real authorization and data-loss hazards:
   - Iterating `allowedRoots.some(r => isPathContainedWithin(relativeTarget, r))` allows relative-path symlink escapes when a path resolves differently under a secondary root.
   - Empirical testing against Codex CLI `0.177.3` on macOS Seatbelt confirms that `workspaceWrite` protects top-level `<writable_root>/.git` automatically, while `<parent>/<child>/.git` and `<bundle>/<member>/.git` pointer files are writable unless per-member roots or explicit `.git = "read"` carve-outs are used.
   - Placing multi-repo bundles under legacy `worktrees/<threadId>` collides with pre-existing single-repo checkouts that occupy `worktrees/<threadId>` directly.
   - Keying Git RPCs and UI state solely by `repositoryId` fails when multiple local checkouts share a normalized remote URL or when external GitHub repository IDs differ from local IDs.
   - Unattended scheduled automations (`PairedRunner`) do not provision per-run worktrees and resolve bound named environments dynamically, meaning editing a saved environment to add a writable repository could silently widen unattended write scope.

## Options considered

1. **Parent-folder direct checkouts only (no multi-writable repo sets or coordinated worktrees).** Simple, but forces all related repos to be siblings on disk and prevents parallel worktree-isolated threads across a multi-repo stack.
2. **Synthetic symlink workspace directory for arbitrary multi-writable repos.** Breaks `realpathSync`, Codex Seatbelt containment, `pnpm`, `tsc`, and Git worktree resolution.
3. **Unified real-path multi-repo model with separated identities, isolated worktree bundles, resolve-once path guards, revision-aware Git targeting, and fail-closed unattended automation gating (chosen).** Supports both depth-1 parent-folder discovery and arbitrary multi-writable repo sets using real directories only (zero symlinks), cleanly separates environment definitions, consent, immutable revisions, and disposable worktree resources, and keeps unattended automations strictly single-primary or read-only.

## Decision

Option 3.

### 1. Separation of four distinct identities and lifecycles

1. **Saved Environment Definition (`workspace_environments`):** Stores `writable_repository_ids_json` alongside `primary_repository_id` (kept synchronized as the designated starting `cwd` repository) and `reference_repository_ids_json`.
2. **Authorized Scope & Interactive Escalation:** Every environment creation or update runs a canonical effective-authority diff (`compareEffectiveEnvironmentAuthority`) across all writable roots, reference roots, capability profile, and approval mode. Adding any newly writable path, promoting a reference root to writable, or expanding runtime authority requires explicit confirmation and invalidates remembered draft/project-default consent—even when `cwd`, `environmentId`, profile, and approval mode are unchanged.
3. **Immutable Execution Snapshot (`thread_environment_revisions` + `thread_environment_roots`):** Forward-only SQLite migration `v20` widens `thread_environment_roots.role` to `('primary', 'writable', 'nested', 'reference')`, links `worktree_bundle_id` and `selection_json` onto `thread_environment_revisions`, and never mutates committed revision snapshots in place. Every role switch in `ThreadHost` and live grant revocation is exhaustive and fails closed on unknown roles.
4. **Managed Worktree Resource Lifecycle (`managed_worktree_bundles` + `managed_worktree_members`):** Disposable multi-repo worktree bundles live in a dedicated namespace separate from legacy `worktrees/<threadId>` paths:
   `<appDataDir>/worktree-bundles/<threadId>/<bundleId>/<memberDirName>`
   where `bundleId` is allocated independently of SQLite `revision_number` and `memberDirName` is derived safely from each checkout's on-disk directory basename (case-insensitively collision-checked).

### 2. Parent-folder discovery and tombstone-safe reconciliation

- Registering a non-Git parent folder (`kind: "folder"`) or calling explicit `repo.list({ refresh: true })` (plus parent-folder environment resolution) runs a coalesced, bounded depth-1 scan (`discoverNestedGitRepositories`, skipping hidden entries, symlinks, noise directories, and linked worktree `.git` pointer files while flagging escaping `.git` pointers).
- Discovered nested Git repositories deduplicate against existing active checkouts by canonical path first, preserving user-registered repositories (`auto_discovered = 0`) and respecting soft-deleted checkouts, archived repositories, and `parent_folder_exclusions` tombstones so explicitly removed repositories are never resurrected on rescan.
- In direct-checkout mode, selecting a parent folder sets `cwd` to the real parent directory and records discovered nested Git repositories as `role = "nested"` roots (`"Included via <parent>"` in UI). In coordinated worktree mode (opt-in on parent folders as well as multi-writable repo sets), Desktop expands the parent folder into its discovered nested Git repositories (capped at `MAX_WRITABLE_REPOS = 10` post-expansion) and provisions a coordinated worktree bundle.

### 3. Coordinated worktree provisioning, reuse, and whole-bundle teardown

- Provisioning records `managed_worktree_bundles` (`provisioning`) and per-member `managed_worktree_members` (`base_commit_sha`, `branch_created_by_bundle`) before running `git worktree add`. On failure of member `k` or before SQLite commit, rollback cleans up only resources proven to belong to that bundle, deletes a branch only if `branch_created_by_bundle = 1` and its ref still points at `base_commit_sha`, and never runs repository-wide `git worktree prune --expire=now` during routine rollback.
- Editing approval mode, reference repositories, or metadata without changing the writable checkout set reuses the existing active worktree bundle across revisions while retiring provider sessions, preserving uncommitted edits.
- Removal in v1 operates on the whole bundle: inspection checks every member worktree plus loose untracked files in the bundle root, refuses unsafe removal without `force: true`, and appends a replacement revision carrying full explicit `environmentRoots`. Thread archive likewise persists full explicit `environmentRoots`.

### 4. Resolve-once multi-root path authorization and honest provider guarantees

- All provider containment guards (`codex-driver.ts`, `claude-driver.ts`, `gemini-acp-driver.ts`) resolve any relative target **once** against the session's actual execution `cwd` (lexical validation, nearest-existing-ancestor `realpathSync`, `.git` segment rejection) before testing membership against `allowedRoots`.
- Five security boundaries are declared separately rather than conflated: source-file editing, host-mediated Git RPCs, provider-native Git commands in linked worktrees (never granting the main repository's `.git` directory writable), arbitrary shell execution, and nested `.git` protection.
- Empirical Codex `0.177.3` Seatbelt verification confirmed that per-member writable roots protect each member's `.git` pointer and block loose files in the bundle root, whereas a single parent-directory write rule allows shell writes into `<child>/.git` without an explicit `.git = "read"` carve-out. Host Git RPCs verify worktree `.git` pointer targets on every call, and the UI surfaces honest provider-specific sandbox notices.
- Scattered direct-checkout multi-writable environments (worktrees OFF, multiple unrelated paths) pass `writableRoots[]` to Codex, `additionalDirectories` to Claude, and `additionalDirectories` to Gemini/AGY ACP only when `agentCapabilities.sessionCapabilities.additionalDirectories` is advertised; unsupported providers fail closed **before** persisting `createAndSend` with `MULTI_ROOT_REQUIRES_WORKTREE` and offer a one-click switch to coordinated worktrees.

### 5. Host-mediated Changes visibility, revision-aware targeting, and centralized leases

- **Decoupled Changes UI (Amends ADR 0092):** Host-mediated read-only Git status/diff inspection (`CodePanel`) is available for Git-capable attached roots in `folder-read` and `folder-write` direct checkouts as well as `code-execution` and `git-worktree`, without silently granting agent shell execution. Host-mediated Git mutations (`gitStage`, `gitUnstage`, `gitRevertFile`) require `access = "rw"`.
- **Revision- and root-keyed targeting:** Git RPCs, worktree operations, confirmation dialogs, store state, and GitHub PR sync target `{ threadId, environmentRevisionId, rootId }`, rejecting stale revisions with `STALE_ENVIRONMENT_REVISION` and strictly separating local `rootId`/`repositoryId` from external GitHub repository IDs.
- **Centralized `CheckoutLeaseManager`:** Replaces ad-hoc single-path and batch locks with an atomic, FIFO-fair, ancestor-aware lease manager covering interactive direct-checkout turns, Git mutations, worktree operations, and subthread batches. Exclusively owned managed worktree bundles bypass source checkout leases during turns.
- **Session-aware environment manifest:** Injected on the first turn of every fresh (non-resumed) provider session for multi-root, parent-folder, or reference-repo environments without breaking `startsWith("[Resumed conversation context]")` resume detection, escaping all untrusted repo metadata and listing per-repo `AGENTS.md` files.

### 6. Unattended automation scope boundary

- Unattended scheduled automations (`PairedRunner` / `device_execution_grants`) remain strictly single-primary, read-only, or business-data-only. Attempting to grant or execute an automation bound to a multi-writable environment (`writableRepositoryIds.length > 1`) or a parent-folder worktree environment fails closed with `UNSUPPORTED_AUTOMATION_ENVIRONMENT`—including if a previously granted single-repo named environment is later edited to become multi-writable.

## Consequences

- Operators can attach a multi-repo parent folder (such as a workspace root with three sibling repos) or compose arbitrary registered repositories into a single interactive thread, saved environment, Project default, or subthread, with optional coordinated Git worktree isolation and per-repo Changes/PR management.
- Separating saved definitions, consent diffs, immutable revisions, and managed worktree bundles eliminates silent scope expansion, worktree-stranding edits, legacy path collisions, and unsafe rollbacks.
- Keeping unattended multi-repo automations explicitly out of scope (behind a fail-closed gate) preserves ADR 0098's unattended safety guarantees without introducing run-owned automation bundle lifecycles in this change.
