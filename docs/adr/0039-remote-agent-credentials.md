# 0039. Remote agent credentials and an HTTP MCP transport

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0007, 0008, 0014, 0016, 0019, 0022 and 0025. Supersedes
  ADR 0016's deferral of a remote transport and credential issuance, its
  decision 2 for mutations explicitly marked as agent-invocable, and the part
  of its decision 1 that kept MCP out of application route files. The stdio
  server, its operator trust boundary and its environment variables remain
  supported unchanged.

## Context

ADR 0016 limits agents to a stdio process that an operator starts with
database access. Agents that run elsewhere, such as a hosted assistant that
reacts to chat or source-host events, cannot reach the workspace. ADR 0022
added managed agent identities with a responsible member and explicit
resource grants, which is the identity a remote credential can be bound to.
ADR 0008 rules out a public service-token API on the browser transport; that
transport stays a same-origin session transport. A remote agent needs its own
endpoint with its own credential.

Issued secrets already follow two patterns. Invitations (ADR 0011) store only
a SHA-256 token hash and keep the token out of receipts and events because the
browser generates it and sends it as input. Provider keys (ADR 0025) are
encrypted and never returned. A credential the server generates and shows once
fits neither: the action result is stored in the retry receipt, so the
plaintext would persist in `action_receipts`.

## Options considered

1. **Operator-issued static tokens in environment configuration.** No new
   tables, but no per-agent revocation, no receipts and no link to the
   responsible member; it is the service-token API ADR 0008 rules out.
2. **OAuth authorization server for agents.** Standard for MCP clients, but it
   needs client registration, consent screens and token refresh before any
   agent can connect, and most server-side agents hold a static bearer token.
3. **Owner-issued bearer credentials bound to a managed agent identity, served
   by a stateless HTTP MCP endpoint.** Core stores a hash per credential with
   an explicit permission list; issuance, rotation and revocation are ordinary
   actions with receipts. One endpoint, the same tools as stdio.

## Decision

Option 3.

1. **Core owns agent credentials.** A `workspace` action family in core
   (`workspace.agentCredential.issue`, `.rotate`, `.revoke`, `.list`) manages
   credentials for managed agent identities (ADR 0022), guarded by a new core
   permission `agent:manage`. Only a person with live owner membership may use
   them; the reference host grants `agent:manage` to owners only. A credential
   is issued for one enabled identity whose responsible member is still a
   workspace member. It is a 32-byte random secret, formatted `oe_agent_` plus
   43 base64url characters, returned exactly once in the action result. The
   row stores only its SHA-256 hash with the organization, agent ID, credential
   version, permissions, created-by, created-at, optional expiry, revoked-at,
   revoked-by and last-used-at. An identity has at most one unrevoked
   credential. Rotation requires the current version as the expected version,
   issues version + 1 and revokes the old one in the same transaction.
   Revocation erases the hash. Every change publishes
   `workspace.agentCredential.changed` with the agent ID and version only.
2. **One-time result fields.** An action definition may name top-level output
   fields in `secretResultFields`. The runtime returns them to the caller and
   omits them from the stored receipt; a replay with the same retry key
   returns the result without them. The fields must be optional in the output
   schema, which registration checks. The credential secret is the first such
   field. Like invitation tokens and setup codes, it never enters receipts,
   events, logs or listings. A caller that loses the response rotates.
3. **An explicit permission list per credential.** The issuer chooses the
   permissions at issue time. Each must be one the issuer currently holds and
   one that guards an action agents can call (decision 5); anything else is
   rejected. At every call the stored list is intersected with the permissions
   the current composition exposes to agents, exactly as the stdio server
   intersects its operator list, so removing a plugin narrows access and adding
   one never widens it. A credential is not a membership. Managed resource
   checks (ADR 0022) still apply inside each action.
4. **`POST /api/mcp` over the SDK's HTTP transport.** `@owneverything/mcp`
   exports `mcpHttpHandlers`, built on `createMcpHandler` from the pinned
   `@modelcontextprotocol/server`, which serves 2026-07-28 requests and the
   2025 streamable HTTP transport statelessly. Each HTTP request is
   authenticated independently: `Authorization: Bearer <secret>` → SHA-256 →
   credential row in the configured organization → live check that the
   credential is unrevoked and unexpired, the identity is enabled and its
   responsible member is a current member → principal
   `{ kind: "agent", id: agentId }` with the intersected permissions. Nothing
   in the body or other headers contributes to the principal. A failure is a
   uniform 401 that does not say which check failed. A request with an
   `Origin` header other than the public URL is refused, and bodies are bounded
   to 64 KiB, the same limit as `/api/actions`. Last-used time is written at
   most once a minute per credential. Demo installations answer 404.
5. **Agent-invocable mutations.** Action definitions gain an optional boolean
   `agentInvocable` (default false), allowed only on mutations, published by
   `describe()` and recorded in the plugin API snapshot. Both transports serve
   every read action plus every mutation with `agentInvocable: true`; no
   existing action sets it in this decision. A mutation tool takes
   `{ retryKey, input }`, where `input` is the action's published input schema
   and `retryKey` is a 1–128 character key the client chooses. The runtime
   receives it as a workspace-scoped receipt key namespaced to the agent ID, so
   agents cannot collide with each other or with browser keys. Calls go through
   `ActionRuntime.execute` and get ordinary receipts and events, with the
   agent as actor. The credential's permission list must include the action's
   permission.
6. **The host stays MCP-free.** The handler lives in `@owneverything/mcp`,
   which still imports only core and contracts. The reference app and the
   customer template mount it in `src/routes/api.mcp.ts` with the host's
   `getWorkspace()`. Dependency-cruiser allows exactly those route files to
   import the package; the host, core, contracts, modules and other
   application code still may not. A repository without the package omits the
   route and ships no MCP code. The SDK stays contained in one package.
7. **Audit.** Every HTTP tool call writes one JSON line to the web process's
   stdout with the stdio fields (time, organization, agent, run, tool, input
   bytes, outcome, duration) plus `credentialVersion` and `transport: "http"`.
   Stdio lines gain `transport: "stdio"`. Rejected authentication is logged as
   `mcp.auth.rejected` without the token. Credential administration is
   recorded by receipts and events.

## Consequences

A remote agent can read the workspace, and later call explicitly marked
mutations, with a credential an owner can see, rotate and revoke, and every
call stops working once the identity is disabled or its responsible member
leaves. The stdio server keeps its operator trust model and gains the same
mutation rule, so a composition that marks an action exposes it on both
transports.

The credential is a bearer secret. Anyone holding it acts as the agent until
it expires or is revoked; there is no proof of possession or IP binding.
Already-authorized calls may finish during revocation, as in ADR 0008.
Credentials and their hashes are part of the ordinary Postgres backup; a
restored copy accepts the same secrets, so rotating every credential after a
restore is recommended. The endpoint has no rate limit of its own: operators
include `/api/mcp` in proxy rate limits as they do for `/api/actions`.

The HTTP actor carries no run ID; run records for remote agents remain future
work. There is no browser screen for credentials yet; signed-in owners call the
actions through `/api/actions`. The operator action CLI acts as a service and
cannot issue credentials. OAuth for MCP clients,
per-credential resource grants beyond the identity's grants, and streaming
notifications are not provided. `agentInvocable`, `secretResultFields`, the new
permission, actions and event are additive plugin API **0.4.5**; marking an
action invocable later is additive, and unmarking it is breaking.
