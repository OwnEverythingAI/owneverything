# 0106. Desktop agent subthread MCP tools and Business data mode ergonomics

- **Status:** Accepted
- **Date:** 2026-12-30
- **Amends:** ADR 0092 (Desktop capability profiles and code environment boundary), ADR 0097 (Desktop multi-repo registry and subthreads)

## Context

Two desktop usability gaps appeared during everyday multi-workspace and multi-provider use:

1. **Subthreads required Lead mode and manual confirmation clicks.** Under ADR 0097, child subthreads could only be launched through human UI clicks (`thread.spawnChild` / `thread.spawnBatch` with `confirmEscalation: true`) or by manually enabling Lead coordinator mode so the agent could emit an `oe-subthreads` proposal card. Ordinary threads had no agent-callable tool to delegate a task (such as asking another provider/model like Claude Opus to review a local worktree diff), no automatic report back to the parent thread when the child finished, and no model selector in the subthread UI.
2. **Business data only mode silently aborted Antigravity (`agy`) turns.** In `workspace-only` (`business`) mode, OwnEverything injected no system orientation telling the agent that local shell/filesystem tools were disabled. Because `agy` cannot hide built-in tools like `run_command` via CLI flags (unlike Claude Code's `--tools ""`), models naturally issued exploratory shell commands (e.g., `ls -la`) alongside OwnEverything MCP tool calls. When `GeminiAcpDriver` auto-denied `run_command` with `reject_once`, `agy 1.6.6` immediately terminated the entire `session/prompt` turn with `stopReason: "end_turn"` and zero assistant text, which OwnEverything saved silently as a completed empty turn.

## Options considered

1. **Relax `business` isolation to permit local shell execution and allow unrestricted agent thread spawning.** Breaks workspace-only confinement and allows privilege escalation from business chats or recursive subthread storms.
2. **Keep enforceable capability ceilings while making both flows frictionless by default (chosen).** Inject concise native system prompt orientation across providers, auto-recover when an ACP provider aborts a turn with empty output after a blocked tool call, and expose bounded host-mediated subthread MCP tools (`oe_subthread_*`) with automatic parent callbacks and no privilege escalation.

## Decision

Option 2.

### 1. Native system prompt orientation and `GeminiAcpDriver` empty-turn recovery (Amends ADR 0092)

- `StartDriverSessionParams` accepts an optional `systemPromptAppend` string forwarded through each driver's native system/developer instruction channel:
  - **Antigravity (`agy`):** `_meta.antigravity.systemPrompt.append` on `session/new` / `session/load` when advertised in `agentCapabilities._meta.antigravity.systemPrompt.append`.
  - **Codex:** `developerInstructions` on `thread/start` / `thread/resume`.
  - **Claude Code:** `systemPrompt: { type: "preset", preset: "claude_code", append }`.
  - **BYOK:** appended to `DEFAULT_SYSTEM_PROMPT`.
- For `workspace-only` (`business`) threads, `ThreadHost` builds a concise `[Business Data Mode]` orientation block naming the workspace, directing the agent to `owneverything` MCP tools, and noting that local shell and filesystem execution are disabled.
- In `GeminiAcpDriver`, if a turn resolves with `stopReason !== "cancelled"`, no interrupt was requested, zero streamed assistant text after a policy denial, and at least one tool call was blocked by host capability policy (not an explicit user denial), the driver runs **at most one** automatic recovery continuation on the same ACP session instructing the model not to retry blocked local tools and to continue with allowed tools. If the turn still produces zero assistant text after recovery, the driver emits `turn_failed` (`POLICY_DENIED`) with a clear explanation instead of silently completing an empty message.

### 2. Host-mediated agent subthread MCP tools and automatic parent reporting (Amends ADR 0097)

- `SemanticMcpGateway` exposes four host-mediated local MCP tools on **every top-level human-interactive thread** (not child threads and never unattended/scheduled/automation runs), respecting `workspaceAuthority` (`read` for list/read, `internal_write` for spawn/message — denying on `deny` and requiring `desktop_confirmation` on `confirm`) and participating in gateway turn dispatch fencing:
  - `oe_subthread_list` — lists existing child subthreads of the current parent thread along with available desktop providers/models and the parent thread's attached repositories.
  - `oe_subthread_spawn` — spawns and starts a 1-level child subthread immediately under the current parent thread with optional `providerId`, `model` (globally ranked exact ID, exact label, or unambiguous fuzzy match against discovered catalogs; raises `AMBIGUOUS_MODEL` on ambiguity and validates/clears incompatible effort), `effort`, `access` (`"inherit" | "read-only" | "workspace-only"`), `repositoryId` / `environmentId` (strictly constrained to repositories already attached to the parent thread), `useWorktree`, `branchName`, `baseRef`, `notifyParent` (default `true`), and `retryKey` (parent-scoped idempotency key; keyless same-turn retries also deduplicate deterministically).
  - `oe_subthread_read` — reads a child thread's status, recent messages (with configurable `maxCharsPerMessage` up to 24,000), pending interactions, and resolution outcome (strictly scoped to children owned by the calling parent thread whose capability profile and repository scope do not exceed the parent's).
  - `oe_subthread_message` — sends a follow-up turn (with optional parent-scoped `retryKey` and deterministic same-turn keyless deduplication) to an existing child thread owned by the calling parent thread, enforcing the parent capability, approval-mode, repository-scope, worktree-isolation, and `workspaceAuthority` ceiling both before and inside the child thread's serialized queue.
- **Security ceilings and concurrency bounds preserved without confirmation friction:**
  - **Maximum 1 level of nesting:** child threads never receive `oe_subthread_*` tools and cannot spawn grandchildren.
  - **No privilege or repository scope escalation:** a child's `capabilityProfile` never exceeds its parent's profile (`business` parents can only spawn `workspace-only` children), `localApprovalMode` never exceeds `min(parent.localApprovalMode, "accept-edits")` (never `full-access`), `workspaceAuthority` is intersected with the parent's authority, agent spawns cannot attach repositories outside the parent thread's attached roots, and writable children spawned from a `git-worktree` parent cannot disable worktree isolation (`useWorktree: false` is rejected with `POLICY_DENIED`).
  - **Read-only inspection of parent worktrees:** when a parent thread runs in a managed `git-worktree` (single or bundle) and spawns a child with `access: "read-only"`, the child runs in `folder-read` (`standard`) directly against the parent's verified managed worktree directory while re-verifying underlying repository folder grants on every turn, supporting read-only Git status/diff inspection and blocking parent worktree removal while a read-only child reader is active.
  - **Bounded child count and provider startup:** agent-spawned children are serialized per parent and capped at 20 active agent-spawned children per parent thread; concurrent provider session startup for agent-spawned children is bounded by the `SessionPool` concurrency limit.
- **Automatic parent callback:** when a child thread spawned with `notifyParentOnComplete: true` finishes (`completed`, `failed`, `unknown_outcome`, or `interrupted`), `ThreadHost` delivers a concise `[Subthread ...]` report turn with child output wrapped in `<subthread_output>` untrusted-data framing to the parent thread asynchronously (preserving `subthread_report` provenance across queuing, treating report turns as unattended for schedule-mutation/publish hard blocks, capping consecutive automatic report turns at 8 until real human input resets the budget, skipping/cancelling queued reports if the parent is archived or interrupted by the user, and preserving `notifyParentOnComplete` across child environment updates).
- **UI parity:** `SuggestedSubthreadsCard` matches, forwards, and displays `model`/`effort`, and the manual **New subthread** form in `ContextRail` includes profile- and readiness-aware Provider and Model selectors with lazy catalog discovery.

## Consequences

- Asking any agent in any normal thread to delegate work or request a cross-model review works directly without toggling Lead mode or clicking intermediate confirmation cards, while preserving strict 1-level nesting and capability ceilings.
- Business data only threads orient models immediately and recover cleanly from `agy` permission-denial turn aborts instead of producing silent empty replies.
