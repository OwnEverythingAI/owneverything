# 0025. Workspace agent connections and usage budgets

- **Status:** Accepted
- **Date:** 2026-10-28
- **Extends:** ADRs 0007, 0011, 0017, 0022, 0023 and 0024. Supersedes the
  server-only provider administration limit in ADR 0022 for explicitly managed
  connections. The legacy operator adapter remains supported.

## Context

The reviewed onboarding workflow already enforces resource grants, source
versions and atomic approval. Workspace owners need to configure provider
connections and models, bound usage and diagnose interrupted requests without
editing application code. A model credential must not confer business authority.
The one-adapter-per-port rule must continue to hold when several providers are
available to a workspace.

## Decision

1. **Explicit connections and routing.** Agents owns workspace-scoped connection
   records, allowed models with operator-supplied token prices, budgets, attempts
   and worker health. Owners with `agents:manage` administer them through ordinary
   versioned actions. Configuration binds an onboarding project to one connection
   and model; managed adapters use the separate ports from ADR 0024. There is no
   fallback. A null binding preserves the original operator adapter, whose usage
   is outside managed budgets. The reference host grants administration only to
   owners, and live membership is checked on every action and receipt replay.
2. **Encrypted credentials.** The composition root injects a 32-byte base64
   encryption key. AES-256-GCM ciphertext is authenticated against organization,
   connection and credential version. The deployment key is not stored in the
   database. Browser responses, receipts, events and error messages never contain
   plaintext provider keys or ciphertext. Workers read and decrypt credentials
   server-side after claiming work; claim receipts contain credential references
   and the bounded, authorized project context, never the credential itself.
   Revocation erases the current ciphertext. Key or model changes invalidate
   validation. Missing encryption configuration disables managed setup.
3. **Validation outside transactions.** Owners queue a check. A worker leases it,
   checks every allowed model through the chosen adapter and commits a sanitized
   result. Version and lease checks reject stale results after rotation/revocation.
   Validation is a non-inference model metadata check, not a billing or inference
   guarantee. Restarted or expired validation does not imply a successful check.
4. **Reserve before requesting.** A workspace transaction lock serializes budget
   changes, connection changes and managed claims. Every attempt snapshots its
   connection version, model and prices. It reserves an estimate for 100,000 input
   tokens and 4,096 output tokens before committing a two-minute lease. The input
   allowance conservatively covers the existing 24,000-character serialized
   context and fixed prompt. Integer microUSD calculations round up with integer
   arithmetic. The monthly UTC limit uses settled estimates plus all outstanding
   reservations, including unresolved requests from earlier months. Concurrency
   counts reserved and uncertain attempts. Budgets are local estimates based on
   configured prices; provider billing remains authoritative.
5. **Unknown does not mean free.** Successful reported usage settles against the
   snapshotted prices. Missing usage, invalid output with unavailable usage,
   interrupted calls and expired leases retain the reservation as uncertain.
   Cancellation cannot cancel a remote request or release its cost. A workspace
   owner explicitly reconciles an uncertain attempt with confirmed usage and cost,
   using an expected version after its original lease expires. No automatic retry
   or provider fallback is added.
   A reported overage is recorded rather than silently capped, preventing further
   admission when the resulting budget is exhausted.
6. **Keep business authority separate.** Managed workers recheck live resource
   access, configuration/source versions, connection validation and credential
   version before submission. Approval still requires the responsible person and
   the exact proposal version, and creates artifacts atomically. A model key or
   operations permission grants no access to private proposals. Operations lists
   expose run identifiers, states and usage metadata, not project titles, source
   context, proposals or generated document contents. Already-authorized remote
   requests may finish after revocation; their usage still needs reconciliation.
7. **Observable and portable.** Operations shows connections, budget, recent
   attempts, safe run metadata and worker heartbeat. Idle probes are read-only;
   heartbeat writes are throttled. All records and ciphertext are part of the
   existing database backup. Restore requires the encryption key separately, or
   fresh provider credentials. Workers remain stopped while evaluating a restored
   copy. Interrupted attempts require reconciliation before renewed paid work.

## Upgrade contract

The existing operator adapter, worker entry point and default server plugin
remain supported. Managed setup uses `createAgentsServerPlugin` with an injected
key and `runManagedAgentOnce` with the same key and configured platform. Existing
onboarding rows migrate with null connection/model bindings. New actions,
permissions and optional/defaulted configuration inputs are additive. Schema
migrations are append-only and run with all writers stopped under the existing
installation procedure.

Configuration callers that omit the new routing fields retain the existing
binding; an explicit null connection/model pair selects the legacy adapter.
Provider/model bindings cannot change while a run is running. Legacy claims
share the management lock so a queued run cannot race with a routing change.

## Consequences

An owner can manage credentials and provider selection from the product while
retaining scoped human review and tested restore. The system does not promise
that local estimates equal invoices, that a metadata check proves a paid request
will succeed, or that stopping a worker cancels a remote call. The deployment
operator remains responsible for protecting and backing up the encryption key.
There is no general workflow engine, automatic software deployment, arbitrary
provider endpoint, credential export in plaintext or administrator access to
private collaboration content.
