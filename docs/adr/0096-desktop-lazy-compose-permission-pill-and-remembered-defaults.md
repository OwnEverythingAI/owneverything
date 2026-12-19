# 0096. Desktop lazy compose, permission pill, and remembered defaults

- **Status:** Accepted
- **Date:** 2026-12-18
- **Extends:** ADR 0090 (Desktop multi-thread host and durable store), ADR 0091 (Desktop semantic MCP gateway and execution policy), ADR 0092 (Desktop capability profiles and code environment boundary), ADR 0093 (Desktop single-window inline workspace WebView and OAuth pairing), ADR 0094 (Desktop single-rail shell, system-browser OAuth, and WebView session handoff), ADR 0095 (Workspace approval policy and delegated trust)

## Context

Desktop workspaces pair OwnEverything business tools (via the semantic MCP gateway and ADR 0095's workspace approval policy) with optional local folder or Git worktree environments. Combining two UX and safety concerns revealed gaps in the initial thread creation and permission controls:

1. **Eager empty-thread creation and lost pre-send drafts.** Opening a fresh composer created an empty `"New thread"` record in SQLite before any message was sent. Navigating away left orphaned empty threads in the sidebar, while unsent drafts, attachments, or environment selections were vulnerable to reload loss.
2. **Conflating environment attachment with local turn approval posture.** Users need a clear boundary between *what local resource is attached* (`workspace-only`, `granted-folder`, `git-worktree`) and *how much local autonomy each turn receives* (`Standard`, `Accept edits`, `Full access`), without ever weakening workspace governance over external side effects or misrepresenting what each provider runtime can enforce.
3. **Remembering composer ergonomics safely across sessions.** Operators expect their preferred provider, model, reasoning effort, and local environment defaults to persist per workspace and member, while elevated local execution (`Full access`) must never become an implicit sticky default.

## Options considered

1. **Single flat permission dropdown combining environment kind and approval level; store drafts and defaults in WebView `localStorage`.** Couples environment changes to approval wording, leaks drafts/defaults outside connection-scoped cleanup, and splits policy state across WebView storage and the Rust/Node host.
2. **Lazy compose backed by SQLite pre-send drafts, an orthogonal `(environmentKind, LocalApprovalMode)` matrix, honest driver enforcement declarations, and connection-scoped remembered defaults (chosen).** Keeps all durable state, policy clamping, and capability enforcement in the sidecar and Rust policy boundary while presenting one coherent composer surface.

## Decision

Option 2.

### 1. Orthogonal attachment ceiling vs. `LocalApprovalMode`

Thread capability boundaries separate the **attachment ceiling** (`environmentKind`: `"workspace-only" | "granted-folder" | "git-worktree"`) from the per-turn **local approval posture** (`LocalApprovalMode`: `"standard" | "accept-edits" | "full-access"`):

| `environmentKind` | `LocalApprovalMode` | Resolved `capabilityProfile` | Runtime behavior |
| --- | --- | --- | --- |
| `workspace-only` | `standard` (clamped; others disabled) | `business` | OwnEverything MCP and conversation only; empty scratch `cwd`, native local file and shell tools disabled. |
| `granted-folder` | `standard` | `folder-read` | Local file reads confined to the granted folder; writes/edits and shell commands are denied outright by the runtime, surfacing an explicit environment-switch prompt to `Accept edits`. |
| `granted-folder` | `accept-edits` | `folder-write` | Local file reads/writes inside the granted folder allowed without per-edit confirmation; shell commands (`Bash`, `PowerShell`, `shell_tool`, `execute`) are disabled/denied (shell commands prompt interactively only under `git-worktree` + `accept-edits`). |
| `granted-folder` | `full-access` | `code-execution` | Full local file and command execution inside the granted folder (explicit confirmation per turn/selection; never persisted). |
| `git-worktree` | `standard` | `code-execution` | Worktree active with standard interactive confirmations for file edits and shell commands. |
| `git-worktree` | `accept-edits` | `code-execution` | File edits inside the worktree auto-accepted; shell commands still governed interactively. |
| `git-worktree` | `full-access` | `code-execution` | Full local autonomy inside the worktree (explicit opt-in; never persisted). |

`resolveEffectiveLocalApprovalMode` and `clampLocalApprovalMode` enforce valid pairings deterministically on both client and host, failing closed whenever a request exceeds the attached ceiling.

### 2. Workspace governance floor across all local modes

ADR 0091's workspace `confirm` floor remains invariant across **every** `LocalApprovalMode`, including `"full-access"`. `Full access` governs only local workspace/folder operations (file edits and local commands) and **never** bypasses `desktop_confirmation` for MCP tools classified as `external_effect`, `destructive`, or `admin`. Workspace confirmation rules are evaluated on the semantic MCP gateway and remain authoritative regardless of driver approval flags.

### 3. Honest per-driver confinement guarantees and caveats

Drivers declare `supportedApprovalModes` alongside `supportedProfiles` so the UI and host represent actual runtime enforcement honestly:

- **Direct API providers (`byok`):** OwnEverything MCP only; no native local file or shell tools exist in the runtime (`"standard"` only, `business` profile).
- **Codex CLI:** Enforces OS-level Seatbelt / Landlock sandbox policies per profile: `business` isolates `CODEX_HOME` with `readOnly` sandbox and no local access; `Standard` on a granted folder (`folder-read`) uses `sandbox: "read-only"` (`readOnly`) + `approvalPolicy: "on-request"` (denying writes and commands, while reads of world-readable OS paths outside `cwd` are not confined by Seatbelt/Landlock); `Standard` on a worktree (`code-execution`) uses `sandbox: "workspace-write"` (`writableRoots: [cwd]`, `networkAccess: false`) + `approvalPolicy: "untrusted"` so edits and commands prompt interactively; `Accept edits` (`folder-write` / `code-execution`) uses `sandbox: "workspace-write"` + `approvalPolicy: "on-request"` with driver-side `.git`/path-contained edit auto-accept; and `Full access` auto-accepts command approval requests so any command escalation outside `workspace-write` runs under the local OS user account after fresh confirmation.
- **Claude Code CLI:** Uses `buildClaudeProfileOptions` with `permissionMode: "default"` across all four profiles alongside isolated `HOME`/settings in `business` mode, enforcing `LocalApprovalMode` dynamically per turn inside `canUseTool` (`evaluateClaudeCanUseTool`). In `code-execution`, `Bash`/`PowerShell` runs under the local OS user account without an OS filesystem sandbox, hence fresh interactive confirmation is mandatory before `Full access`.
- **Gemini ACP (`agy` / `gemini`):** Passes `--sandbox` (plus `--include-default-customizations=false` for `agy` only, not `gemini`) alongside isolated `HOME` and client-side ACP containment checks in `business`, `folder-read` (`Standard`), and `folder-write` (`Accept edits`), omitting `--sandbox` only in `code-execution` (`Full access` / `git-worktree`). In `code-execution`, non-`execute` filesystem tools still enforce `cwd` containment and block `.git/`, while `execute` runs under the local OS user trust boundary. The UI surfaces this honesty caveat wherever `gemini` is used with local folders.

### 4. Confirm-on-escalate and unified creation/escalation gate

- Under `granted-folder` + `Standard` (`folder-read`), local writes and commands are denied outright rather than prompted inline; the UI surfaces an explicit environment-switch prompt to escalate to `Accept edits` (`thread.updateEnvironment(..., confirmEscalation: true)`).
- Both thread creation (`thread.create`, `thread.createAndSend`) and environment escalation (`thread.updateEnvironment`) pass through one shared validation gate requiring `confirmEscalation: true` for non-`business` or `full-access` modes; remembered defaults and restored drafts still prompt once per composer session before elevating.
- Choosing `"full-access"` requires explicit user acknowledgement in the current session/composer and is automatically downgraded if persisted defaults or capability ceilings do not permit it.
- Changing `localApprovalMode` or `environmentKind` for an existing thread flows through `thread.updateEnvironment`, persisting both `environment_kind` and `execution_policy_json.localApprovalMode`, emitting `environment_updated`, and retiring active provider sessions so prior `Allow for session` / `Accept edits` approvals cannot persist across downgrades.

### 5. Lazy compose and pre-send SQLite drafts

- Selecting "New thread" opens an ephemeral compose state without inserting a `threads` row in SQLite.
- Before first send, composer state (draft text, staged attachments, provider, model, effort, `environmentKind`, `folderPath`, `useWorktree`, `localApprovalMode`) is persisted in SQLite (`compose_drafts`) keyed by `(workspace_connection_id, member_id)` with `connection_generation` verified on `get_compose_draft` to discard stale drafts across connection/token changes.
- Sending the first turn calls `thread.createAndSend` (`create_thread_and_accept_turn`), which atomically inside a single `BEGIN IMMEDIATE` transaction checks `(workspace_connection_id, member_id, client_request_id)` idempotency on `threads`, inserts the thread (auto-titled via `deriveTitleFallback`), inserts the first turn, user message, and `turn_accepted` event, and deletes the staged `compose_drafts` row.
- Pre-send attachment IPC methods (`draft.attachment.save` / `draft.attachment.delete`) are allowlisted in Rust `ipc_policy.rs`, while the sidecar validates MIME/size/count and stages files under `_drafts/<safeWsId>/<principalKey>/<safeDraftId>` (non-symlink and `realpathSync`-verified, promoted to `<scratch>/<threadId>/.attachments/` on `createAndSend`), not SQLite's `blobsDir`. When the workspace connection changes, is revoked, or logs out, connection-scoped drafts and `_drafts/<safeWsId>` are purged.
- On startup, a safe migration/maintenance sweep (`list_empty_legacy_threads` + `delete_empty_legacy_thread`) removes only genuinely empty legacy `"workspace-only"` `"New thread"` rows created by earlier eager-create builds (strictly requiring `environment_kind = 'workspace-only'`, `title = 'New thread'`, `origin_kind = 'user'`, `archived_at IS NULL`, and zero child rows across all child tables).

### 6. Sidecar-stored remembered composer defaults

Remembered defaults live in SQLite (`workspace_composer_defaults`) keyed by `(workspace_connection_id, member_id)` and record `{ providerId, model, effort, environmentKind, folderPath, localApprovalMode }`.

- Defaults are clamped on both write and read: `"full-access"` is **never persisted** in `workspace_composer_defaults`, and defaults clamp to `"standard"` unless `autoAcceptEditsOptIn` is explicitly `true` and `localApprovalMode === "accept-edits"` on a non-`workspace-only` environment.
- Connection revocation or account removal clears `workspace_composer_defaults` alongside `compose_drafts` for that connection.

## Consequences

- Opening "New thread" no longer pollutes the thread list with empty `"New thread"` entries or triggers needless sidecar/driver initialization before a prompt is sent.
- Draft text, attachments, and chosen composer settings survive reloads and connection switches cleanly while remaining strictly fenced by `(workspaceConnectionId, memberId)` and `connectionGeneration`.
- Local approval posture (`Standard`, `Accept edits`, `Full access`) is decoupled from attachment scope and presented honestly per driver, while ADR 0091's workspace `confirm` floor guarantees external/destructive/admin MCP effects always require explicit approval.
- Remembering `"full-access"` across restarts or threads is prevented at the storage boundary, preserving deliberate opt-in for unrestricted local execution.
