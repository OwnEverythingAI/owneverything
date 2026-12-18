# 0090. Desktop multi-thread host and durable store

- **Status:** Accepted
- **Date:** 2026-12-18
- **Extends:** ADR 0061 (v0.5 reset), ADR 0062 (Personal AI Connections and operational authority boundaries)

## Context

`apps/desktop` began as a thin launcher and paired automation runner with an in-memory sidecar, a utility request/response bridge, and separate handling for Local Mode versus paired cloud workspaces. Evolving the desktop application into a multi-thread business operating cockpit introduces concurrent long-lived conversations, streaming model output, interactive confirmations, durable follow-up queues, local subprocess lifecycles, and offline-resilient restart recovery.

Four structural gaps prevented the existing desktop design from safely hosting concurrent business threads:

1. **Runtime packaging and Local Mode assets.** Production builds previously resolved `"node"` from the ambient `PATH` and expected Local Mode web and migration artifacts from a repository checkout rather than bundled application resources.
2. **Sidecar supervision and process lifecycle.** `SidecarSupervisor` ignored the sidecar's startup readiness signal, lacked process-generation fencing, held no persistent child-process ledger, and offered no streaming channel or bounded restart rehydration.
3. **Persistence and crash recovery.** Without an embedded durable store, interrupted turns, pending interactions, follow-up queues, and in-flight mutations could not survive crashes without risking silent duplication of external business actions.
4. **Window and command boundaries.** Privileged desktop commands were not restricted through Tauri `AppManifest::commands` and caller WebView validation, leaving `"workspace-*"` windows protected only by configuration tests rather than runtime manifest enforcement.

## Options considered

1. **Keep thread state in memory or move all thread execution and SQLite ownership into Rust.** Keeping state in memory loses active work on crash or quit; moving SQLite and thread execution into Rust duplicates runtime logic away from the TypeScript provider SDKs, gateway, and local runtime while adding a cross-language transactional protocol.
2. **Host threads in a Node sidecar with a single-writer `node:sqlite` worker and pinned bundled runtime, supervised by Rust (chosen).** Keeps all provider protocols, MCP gateway logic, and transactional SQLite persistence in one Node process tree while Rust owns OS integration, Keychain secrets, supervision, and WebView/IPC boundaries.

## Decision

Option 2.

1. **Business-first desktop thread host.** `apps/desktop` is a persistent multi-thread business operating cockpit. Local code and repository workflows are opt-in capabilities layered through ADR 0092 rather than the default assumption for threads or workspace conversations.
2. **Clear Rust / Node ownership boundary.**
   - **Node (`apps/desktop/sidecar/`)** owns thread execution, the `ThreadHost` state machine, provider drivers, the local `SemanticMcpGateway` (ADR 0091), and all durable thread persistence.
   - **Rust (`apps/desktop/src-tauri/`)** owns OS integration (single-instance advisory lock, keep-awake during active turns, sleep/wake notifications, tray and close-to-tray lifecycle), Keychain credential storage, login-shell `PATH` discovery, sidecar supervision, and IPC authorization.
   - The frontend UI communicates exclusively through typed Tauri IPC commands and `Channel` streams and never calls `fetch()` directly.
3. **Pinned Node runtime, login-shell `PATH`, and bundled Local Mode assets.** Packaged releases ship a checksum-verified, pinned Node LTS binary via Tauri `externalBin` alongside bundled Local Mode web and migration artifacts inside application resources. Production builds resolve the bundled Node binary adjacent to the application executable rather than relying on a system Node installation or repository checkout. Rust discovers the user's login-shell `PATH` once at startup (merged with validated per-provider binary overrides) and supplies it to the sidecar during initialization.
4. **Generation-fenced sidecar supervision and `Channel` streaming.**
   - Every spawned sidecar instance receives a monotonic `generation` identifier. Reader tasks, pending RPC maps, and exit handlers ignore or reject events belonging to superseded generations.
   - Startup enforces a versioned `ready` handshake before sending an `initialize` payload containing data paths, `resolvedPath`, provider binary overrides, workspace credentials, and granted folders.
   - Inbound NDJSON lines are length-bounded, unexpected exits trigger bounded exponential-backoff restarts with full rehydration (entering a `degraded` state if exceeded), and shutdown terminates the sidecar process group cleanly.
   - `desktop_thread_rpc` enforces an explicit sidecar method allowlist, returns turn-acceptance acknowledgements immediately rather than holding RPCs open for model duration, and pushes coalesced deltas and durable `thread_events` over `tauri::ipc::Channel`.
5. **Single-writer `node:sqlite` worker store.** Durable thread state is stored in `node:sqlite` (`DatabaseSync`) inside a dedicated `worker_threads` worker using `WAL` mode, `foreign_keys = ON`, `synchronous = FULL` (so committed pre-dispatch intents and transaction boundaries survive OS crashes and power loss), `busy_timeout`, `0700`/`0600` file permissions, numbered forward-only migrations, and content-addressed blob spill for oversized tool outputs. Thread, turn, interaction, tool-execution, grant, and process-ledger transitions commit synchronously; incremental assistant text and reasoning-summary chunks coalesce in memory and flush on a short timer as well as at turn boundaries. Raw workspace or provider secrets are never persisted in SQLite.
6. **Distinct durable identities.** The schema separates `threads`, `thread_workspaces`, `provider_sessions`, `turns`, `messages`, `thread_events`, `interactions`, `queued_inputs`, `tool_executions`, `thread_records`, `thread_view_state`, `child_processes`, `device_execution_grants`, and `paused_checkpoints`:
   - A thread is a durable user-facing conversation and is not conflated with a single `provider_session`; one thread may span multiple provider sessions across restarts, compaction, or environment changes.
   - Thread archival is orthogonal to turn status, pending approvals, unread cursors, and queued follow-ups.
   - Every spawned subprocess (`local-web`, provider processes, paired scripts) receives an isolated process group and deterministic desktop marker metadata at spawn and is recorded in `child_processes` synchronously upon spawn; boot-time orphan reaping verifies OS process start time (within the spawn window), process-group/marker metadata, and command identity before terminating survivors so reused OS PIDs or unrelated processes are never killed by mistake across the spawn-to-insert crash window.
7. **Crash-consistency invariant.** A crash or unexpected restart may lose a small tail of uncheckpointed streaming deltas, but must **never** silently repeat an uncertain external side effect. Mutations commit `intent_logged` -> `confirmed` -> `dispatched` synchronously before upstream dispatch (ADR 0091). On boot reconciliation:
   - Pending `interactions` transition to `expired` with a durable `thread_events` entry.
   - Unconfirmed `tool_executions` (`intent_logged`) transition to `denied`.
   - Confirmed but unverified rows (`confirmed`) transition to `unknown_outcome` and are never auto-dispatched.
   - Dispatched rows (`dispatched`) attempt reconciliation against `workspace.audit.list` using the member-and-token-scoped receipt key (`mcp:user:<shortHash(userId)>:<shortHash(tokenId)>:<retryKey>` -> `r:<sha256(scopedKey)>`); because `workspace.audit.list` requires `audit:read`, non-owners lacking `audit:read`, external integration tools (`ext:*`), offline workspaces, and rotated credentials cannot reconcile via audit and degrade cleanly to `unknown_outcome` on the turn rather than auto-retrying.
   - Interrupted turns without uncertain mutations settle cleanly to `interrupted` for explicit user resume.
8. **Window isolation and `AppManifest::commands`.** Remote and local workspace webviews (`"workspace-*"`) remain separate windows with empty capabilities (`permissions: []`) and origin-pinned `on_navigation`. All privileged `desktop_*` commands are constrained via Tauri `AppManifest::commands` in `build.rs`, explicit non-wildcard `allow-*` grants scoped exclusively to `"main"`, and a runtime caller guard verifying `window.label() == "main"` and trusted origin. Record deep-links from `"main"` pass typed route targets (`module`, `recordType`, `recordId`) constructed and origin-validated in Rust.
9. **Authentication-agnostic `ProviderDriver` SPI and pooled sessions.** Provider drivers implement an explicit capability contract (`supportedProfiles`, streaming, durable resume, cooperative interrupt, HTTP MCP support, structured error codes) with event listeners registered before session start and bounded per-active-thread process pooling with idle eviction. Drivers do not prescribe a single authentication scheme; each supported provider's authentication and execution modes (interactive user-initiated turns versus unattended scheduled runs) must be independently verified as a release gate.

## Consequences

- Business conversations, drafts, follow-up queues, unread cursors, and pending confirmations survive restarts, sleep/wake transitions, and sidecar crashes without duplicating external business mutations.
- Packaged desktop builds run on clean machines without a system Node runtime, package manager, or repository checkout.
- Adding a new provider requires implementing `ProviderDriver` and passing capability and authentication/execution release gates, without altering core thread storage or supervision.
- Maintaining `node:sqlite` inside a worker thread means schema changes require forward-only migrations and explicit handling of worker-bundle packaging alongside the main sidecar entrypoint.
- Keeping `"workspace-*"` in separate windows trades inline single-window embedding in v1 for stronger IPC and origin isolation; inline child webviews are deferred until stable Tauri capability boundaries are verified.
