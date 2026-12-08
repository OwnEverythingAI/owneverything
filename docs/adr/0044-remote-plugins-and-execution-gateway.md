# 0044. Remote plugins, an execution gateway and isolated runtimes

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0003, 0007, 0016, 0018, 0022, 0023, 0025 and 0039. ADR
  0007's rule that plugins are trusted, unsandboxed server code still holds for
  build-time plugins; this decision adds a second, separate installation
  contract for code that is not trusted with the process.

## Context

Plugins are composed at build time and run inside the application process
(ADRs 0003, 0007 and 0018). They can read the database, the environment and
every secret the process holds. That is the right contract for code a
maintainer reviews and ships, and the wrong one for code an agent writes, a
customer pastes in, or a vendor supplies. The [operating loop](../v1-operating-loop.md)
and [workspace implementation plan](../workspace-implementation.md#next-substantial-work)
call for a versioned remote-plugin protocol, an execution gateway that turns
scoped requests into existing authorized actions, and one isolated runtime
adapter, with no database connection and no process credentials in the
sandbox.

ADR 0039 already provides most of a gateway: an HTTP MCP endpoint that
authenticates a hash-stored bearer credential bound to a managed agent identity
(ADR 0022), intersects its permissions with what the composition exposes to
agents, and runs every call through `ActionRuntime` with receipts and retry
keys. What it lacks is a credential that lives exactly as long as one
execution, a way to restrict a principal to a declared list of actions rather
than to whole permissions, and a run ID on the actor.

The first production host is Google Cloud (ADR 0037), whose Cloud Run Jobs can
execute a pre-provisioned container with per-execution overrides and report
execution status through an admin API.

## Options considered

1. **A separate remote-plugin RPC protocol and endpoint.** Purpose-built
   messages, but a second authentication path, audit log, body limit, retry
   rule and client library, all duplicating ADR 0039 and drifting from it.
2. **Run untrusted code in the application process behind a language
   sandbox** (VM contexts, WebAssembly). No new infrastructure, but every
   escape is a full compromise, the process still holds the database
   credentials, and plugins could only be written in one language.
3. **Out-of-process runs that reach the workspace only through the existing
   HTTP MCP transport, with a per-run credential scope.** The sandbox gets one
   short-lived secret and a URL; every effect is an authorized action with a
   receipt. Runtimes are adapters behind a port.

## Decision

Option 3.

1. **The protocol is in contracts, version 1.** `RemotePluginManifest` names
   the plugin, its semver version and `protocolVersion: 1`, its capabilities
   (the public actions it may call, and the event types it may be dispatched
   for), its commands (name, input JSON Schema, result JSON Schema, both
   describing objects), limits (`timeoutSeconds` up to 3600,
   `maxResultBytes` up to 32 KiB) and what to execute: an image pinned by
   digest or an artifact named by SHA-256, so a reviewed manifest names exactly
   one build. `RemoteRunRequest` carries the run ID, plugin, command,
   validated input (at most 16 KiB), gateway URL, protocol version and
   deadline; the sandbox receives it with its credential as a
   `RemoteRunInvocation`. `RemoteRunResult` carries the run ID and either a
   result or a sanitized `{ code, message }` error, plus untrusted usage.
   Command schemas are converted with Zod's JSON Schema support; a schema it
   cannot represent is refused at registration.
2. **An optional module owns installation and runs.**
   `@owneverything/mod-remote-plugins` stores one manifest per name. Only a
   person with live owner membership registers, enables, disables, replaces or
   removes one. Registration rejects an action the composition does not
   define, a mutation that is not `agentInvocable`, any `remote-plugins.*`
   action, an action whose permission the owner does not hold, and an event no
   installed plugin publishes. A registered or replaced manifest is disabled
   until an owner enables it; enabling re-runs the checks and makes that owner
   the responsible member. Each plugin is a managed agent identity
   (`remote-plugin:<id>`, ADR 0022) with no resource grants, enabled exactly
   while the plugin is. A run row records the plugin, a snapshot of the
   manifest, the command, input, status (`queued`, `leased`, `running`,
   `completed`, `failed`, `cancelled`, `uncertain`), lease, attempts, adapter
   handle, result or error, and usage; its receipts are the action receipts
   whose actor carries its run ID. Owners create runs in this decision;
   `remote-plugins.run.create` is not agent-invocable.
3. **The gateway is ADR 0039's transport with a `run` credential scope.**
   When the worker leases a run, core issues a run credential
   (`issueRunCredential`) in the same transaction: `oe_run_` plus 43
   base64url characters, returned once through `secretResultFields`, stored
   only as a SHA-256 hash in `run_credentials`, bound to the run ID and the
   plugin's identity, expiring when the lease does, and revoked (hash erased)
   in the transaction that ends the run. Its permissions are exactly those of
   the declared actions that still exist, are agent-callable and are guarded
   by a permission the responsible owner's role currently grants, plus
   `remote-plugins:report`; its action list is those actions plus
   `remote-plugins.run.complete`. `POST /api/mcp` recognises the prefix and
   accepts the credential only while it is unrevoked and unexpired, the
   identity is enabled and its responsible member is still a member. The
   principal is `{ kind: "agent", id: <plugin identity>, runId }` with the
   intersected permissions and a new optional `Principal.allowedActions`, which
   `ActionRuntime.execute` enforces: any other action is `FORBIDDEN`, even when
   its permission is held. Actions invoked inside an allowed action are not
   restricted. Retry keys are namespaced to the run. The sandbox never
   receives a database connection or a process credential; every business
   effect is an existing authorized action with a receipt, an expected-version
   check where the action has one, and an event.
   **Why not a second protocol:** ADR 0039 already settled authentication,
   hashing, origin and body limits, the agent-callable intersection, audit
   lines, retry semantics and the tool contract. A run is a narrower
   credential, not a different kind of caller, so it is a scope of the same
   model. Plugins in any language need only HTTPS and JSON-RPC, and the
   gateway gains no code that the remote-agent path does not also exercise.
4. **Runtimes are adapters behind `remote-plugins.runtime`** (experimental,
   ADR 0023): `start(request, { runtime, credential, limits })` returns a
   JSON handle; `status(handle)` reports running, exited, failed, cancelled
   or unknown; `cancel(handle)` is best effort. `start` throws
   `RemoteRuntimeNotStarted` only when it is certain nothing ran. Two
   adapters are decided. The **local subprocess adapter** runs an artifact
   whose file checksum matches, with only `PATH` in its environment and the
   invocation on stdin; it is for development and deterministic tests and is
   **not isolation**. The **Cloud Run Jobs adapter** runs a pre-provisioned
   job whose image matches the manifest digest, passing the invocation through
   container environment overrides, and polls the execution through the Cloud
   Run Admin API using `fetch` and an injected token source, with no cloud
   SDK. The job resource itself, with a service account that can reach only
   the gateway URL and has no Secret Manager or Cloud SQL access, belongs to
   the Pulumi program (ADR 0037) and follows separately; the adapter takes the
   project, region and job names as configuration.
5. **Completion goes through the gateway.** A plugin reports its result by
   calling the agent-invocable `remote-plugins.run.complete` with its run
   credential. The action requires the actor's run ID and identity to match
   the run, validates the result against the command's result schema and size
   limit, and commits the outcome; a violation fails the run rather than
   rejecting the call. This is the one path for every adapter: Cloud Run
   cannot return a container's output to the caller, completion is
   authenticated by the same credential as every other effect, and the result
   is recorded with a receipt carrying the run ID. For convenience the local
   adapter forwards a `RemoteRunResult` the process prints on stdout through
   that same action with the same credential.
6. **The worker never decides an uncertain outcome.** `remote-plugins-worker`
   claims one queued run under an advisory lock, starts it outside any
   transaction, records the handle, and polls both the run and the runtime. A
   run whose time limit passes is cancelled at the runtime and marked
   `uncertain`; so is one whose process ends without a result, whose start was
   not confirmed, or whose lease expired (for example after a worker crash).
   Only a certain refusal to start is `failed`. Nothing is retried
   automatically (ADRs 0025 and 0036). An owner reconciles an uncertain run with
   its expected version, after reviewing its receipts, by closing it as failed
   or queueing another attempt (at most three) with the same run ID, so the
   plugin's retry keys replay rather than repeat. Cancelling revokes the
   credential at once and asks the runtime to stop; a process may still finish
   but can no longer call the workspace. Disabling a plugin disables its
   identity, which stops every live run credential at once.
7. **A compact browser page** lists manifests with exactly the actions
   (kind, permission, availability) and events they ask for, enables, disables
   and removes them, queues runs, and shows each run's input, result or error,
   receipts, and cancel or reconcile controls. The configured runtime is
   always shown; the local adapter is labelled "not isolated".

## Consequences

Agent-written or third-party code can run against a workspace without the
database, the environment or any long-lived secret, and everything it changes
is visible as receipts on the run. The same gateway serves remote agents and
remote plugins, so hardening one hardens both.

Remote plugins lose same-transaction outbox publication: each call is its own
transaction, so a multi-step plugin can leave partial effects, which is why
lost outcomes are uncertain and retries reuse the run ID. The run credential
is a bearer secret inside the sandbox for the length of the lease. A change to
the role map or the responsible owner's role applies to the next run; removing
that member, disabling the plugin or cancelling the run applies immediately.
Plugin identities have no resource grants, so actions that check managed agent
grants (Documents, Messaging, project-scoped reads) refuse them until grants
are designed. The worker supervises one run at a time and keeps the runtime
handle only in the run row; a crashed worker leaves the run to expire into
`uncertain`. Command schemas are limited to what Zod can convert.

Declared event types are reviewed but not yet dispatched; automations and
agents creating runs (with a recheck of enablement and the caller's grants)
are future work, as are the UI boundary for plugin-rendered interfaces,
artifact versions and rollback, and credential brokering for external
services. The local adapter must never be used where isolation matters; the
reference composition installs it only when an operator lists local
artifacts. The port stays experimental until a second isolated adapter (a
hosted sandbox vendor) exists.

`Principal.allowedActions`, `issueRunCredential`, `revokeRunCredential`,
`authenticateRunCredential`, the `run_credentials` table, the protocol
schemas, the runtime port and the module's actions and events are additive
plugin API **0.4.10**.
