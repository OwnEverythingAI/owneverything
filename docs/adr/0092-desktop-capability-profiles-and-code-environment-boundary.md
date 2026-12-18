# 0092. Desktop capability profiles and code environment boundary

- **Status:** Accepted
- **Date:** 2026-12-18
- **Extends:** ADR 0090 (Desktop multi-thread host and durable store), ADR 0091 (Desktop semantic MCP gateway and execution policy)

## Context

In early desktop prototypes, environment attachment conflated five separate concerns: whether a local folder was attached, whether local files could be read or modified, whether shell commands could execute, whether Git tooling appeared in the user interface, and how workspace business threads were presented. That coupling created two risks:

1. **Cosmetic isolation in business threads.** Setting an empty working directory or filtering tool names in a user-facing prompt does not confine an underlying agent subprocess if the process retains native file-read tools, shell tools, or ambient user configuration (`HOME` settings, global hooks, plugins, or external MCP servers).
2. **Coding leakage and unsafe worktree cleanup.** Business operators attaching a folder of documents inside a repository do not expect Git controls or shell permissions, and wiring `git worktree remove --force` directly to thread archival risks silently destroying uncommitted or unmerged local work.

## Options considered

1. **Model environment as a single mode enum (`workspace-only` | `granted-folder` | `git-worktree`) driving both UI and process flags.** Keeps one field on the thread, but couples UI chrome to folder paths and implies isolation guarantees that drivers may not enforce.
2. **Separate `WorkspaceConnection`, `ExecutionPolicy` capability profiles, `EnvironmentProvider`, and conditional UI extensions orthogonally, with fail-closed driver declarations (chosen).** Isolates business conversations from local filesystem and coding capabilities while keeping Git workflows opt-in and non-destructive.

## Decision

Option 2.

1. **Orthogonal four-part separation.** Thread capabilities and presentation compose four independent axes, aligning with ADR 0091's composite `ExecutionPolicy` (`{ workspaceAuthority, capabilityProfile }`):
   - **`WorkspaceConnection` (ADR 0091):** business identity, workspace endpoint, member identity, and generation-scoped workspace authority. (`ExecutionPolicy.workspaceAuthority` is evaluated per turn at the gateway without requiring a provider session fork.)
   - **`ExecutionPolicy.capabilityProfile`:** enforceable local host/process envelope for the session (`business` | `folder-read` | `folder-write` | `code-execution`). Changing `capabilityProfile` forks a fresh `provider_session`.
   - **`EnvironmentProvider`:** local resource attachment and lifecycle (`workspace-only` | `granted-folder` | `git-worktree`). `environmentKind` and `cwd` are **immutable per `provider_session`**; changing a thread's environment starts or forks a new provider session rather than mutating a live session in place.
   - **Conditional Code Panel UI (`apps/desktop/src/extensions/code/`):** optional contextual UI driven strictly by the thread's resolved capability set. Core thread surfaces never scatter provider-specific or `git-worktree` conditionals, and the Code Panel is hidden completely on `business` threads and non-code folder attachments.

   **Profile / environment validity matrix and enforcement guarantees:**

   | `capabilityProfile` | Valid `EnvironmentProvider` | Enforcement Guarantee |
   | --- | --- | --- |
   | `business` | `workspace-only` | OwnEverything MCP and conversation only; empty scratch `cwd`, isolated per-session home/settings state, ambient MCP/hooks/plugins stripped, native local file and terminal tools disabled, zero local folder reads/writes or shell execution. |
   | `folder-read` | `granted-folder` | Read-only access confined to explicitly granted local folder; no local file writes, no shell execution, and no Git UI. |
   | `folder-write` | `granted-folder` | Approved file reads/writes confined to explicitly granted local folder; no arbitrary shell/code execution and no Git UI. |
   | `code-execution` | `granted-folder` \| `git-worktree` | Local commands, build tooling, and repository operations inside the granted folder or worktree; surfaces conditional Code Panel UI when backed by a repository/worktree. |

   Invalid `(capabilityProfile, environmentKind)` pairings fail closed before session creation.
2. **Fail-closed driver capability declarations.** Every `ProviderDriver` explicitly declares `supportedProfiles: readonly CapabilityProfile[]` representing only the profiles it can genuinely enforce at runtime.
   - If a driver cannot genuinely enforce the isolation guarantees in the matrix above (including zero local filesystem reads outside scratch `cwd` for `business`), it must omit that profile from `supportedProfiles` and fail closed (`UNSUPPORTED_PROFILE`) before session start rather than presenting a weakened mode as isolated.
   - Independent verification of each provider's supported authentication and execution modes remains a release gate per ADR 0090.
3. **Non-coding folder attachments stay free of Git UI.** Attaching a granted folder under `folder-read` or `folder-write` grants only the approved filesystem capability and never surfaces Git status, worktree controls, or shell toggles unless the thread explicitly activates `code-execution` / `git-worktree`.
4. **Worktree retention on archive and safe cleanup checks.** Archiving a thread hides it from the active list while **retaining** any associated `git-worktree` environment by default. Destructive worktree removal (`git worktree remove`) must never run automatically on archive; cleanup requires an explicit user action guarded by ownership verification, dirty working-tree inspection, and commit-reachability checks.

## Consequences

- Business threads provide an explicit, enforceable `business` boundary by default while allowing folder attachments and opt-in coding environments to share the same durable thread host and MCP gateway.
- Users cannot accidentally expose local files or Git worktrees in a `business` thread if a driver lacks verifiable local-access confinement; unsupported combinations fail closed up front.
- Switching a thread's `capabilityProfile` or `EnvironmentProvider` (`workspace-only` to `granted-folder` or `git-worktree`) creates a fresh `provider_session` with explicit context rather than mutating an active process's working directory or credentials.
- In Local Mode, enabling `code-execution` runs subprocesses under the same OS user account as the local web server and database; `code-execution` therefore remains an explicit opt-in capability carrying standard local-user OS trust boundaries.
- Retaining worktrees on thread archive preserves local work across archive/unarchive cycles while requiring an explicit cleanup flow before reclaiming disk space.
