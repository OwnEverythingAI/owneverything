# Manage agent providers and usage

Workspace owners use **Agents → Workspace operations** to manage provider
connections, allowed models, estimated usage budgets and interrupted attempts.

## Deployment setup

Generate a deployment encryption key once:

```sh
openssl rand -base64 32
```

Store the result as `OWNEVERYTHING_AGENT_ENCRYPTION_KEY` in the deployment's
secret configuration. Supply the same value to the web process (and any
standalone `pnpm worker` process if `OWNEVERYTHING_EMBEDDED_WORKER=0`);
never put it in tracked source. Restart after configuring it and apply
migrations with writers stopped. The unified worker runs the Agents validation
loop automatically whenever the `agents` app is enabled and
`OWNEVERYTHING_AGENT_ENCRYPTION_KEY` is configured. An owner cannot add managed
connections until this key is configured.

The reference installation composes the provider plugins. Customer hosts use
`createAgentsServerPlugin({ encryptionKey })` from
`@owneverything/mod-agents/server`, plus
`anthropicManagedAgentProviderPlugin()`, `openAIManagedAgentProviderPlugin()`,
`googleManagedAgentProviderPlugin()`, `openAICompatibleManagedAgentProviderPlugin()`,
and/or `ollamaManagedAgentProviderPlugin()` from `@owneverything/mod-agents/providers`.
Grant `agents:manage` explicitly to the owner role. The worker calls
`runManagedAgentOnce(platform, organizationId, encryptionKey)` from `/worker`.
Modules and adapters do not read environment variables themselves.

## Connect and select a model

1. Open **Workspace operations → Add provider connection**. Enter a name,
   provider (`anthropic`, `openai`, `google`, `openai_compatible`, or `ollama`),
   optional base URL (for `openai_compatible` or `ollama`), API key (optional
   for keyless local `ollama`/`openai_compatible`), and pick models from the
   curated list or enter custom model IDs enabled for that provider account.
2. Curated models pre-fill default input/output cost estimates in US dollars
   per million tokens, which you can override per model. Provider invoices
   remain authoritative.
3. Save the connection. Its panel stays open: choose **Queue validation**. The
   worker checks credentials and model metadata without making a paid inference
   request. To return to a connection later, open it from the **Provider
   connections** list.
4. Configure a monthly budget in US dollars and the maximum concurrent
   attempts. Each managed attempt must fit its full reservation before the
   worker sends it.

The browser takes every amount in dollars. The actions and the database store
whole microUSD (`1 USD = 1,000,000 microUSD`), so a $10 budget is
`monthlyMicroUsd: 10000000` in `agents.budget.configure`.

A validated connection means the credential could retrieve metadata for the
selected models. It does not prove inference permission, balance, endpoint
compatibility or future availability. Anthropic models must support Messages;
OpenAI models must support text Chat Completions with `max_completion_tokens`.
Restricted keys need model-read access for validation. The Anthropic adapter
uses workspace-scoped keys. There is no silent provider/model fallback.

## Budgets and attempt history

Budgets apply to managed connections.

The worker reserves the cost of 100,000 input and 4,096 output tokens at the
selected model's saved rates. This intentionally conservative input allowance
covers the bounded project context and fixed prompt. It can be much larger than
a normal request's settled estimate. Insufficient allowance leaves work queued;
raising the budget permits admission without consuming another attempt.

Reported usage settles the reservation using snapshotted rates and integer
rounding. Changing connection prices does not rewrite old estimates. Input
counts include reported cached categories; OpenAI completion counts already
include reasoning tokens. Cache pricing, tiers and vendor pricing changes can
make the local estimate differ from an invoice. A zero price is an explicit
zero-cost estimate, not a free provider guarantee.

Monthly totals use UTC calendar months. Budget admission uses exact integer
totals. At extreme amounts, displayed totals stop at the safe integer ceiling
and the spend and held figures say that they are capped; admission still uses
the full total.
Outstanding reservations remain held
across month boundaries. Reserved and uncertain attempts count against the
concurrency limit. Unknown usage is never converted to zero. Operations displays
recent attempts and run states without revealing private content.
Workspace management permission does not bypass document or channel permissions.

If a provider call fails or the worker stops, inspect the attempt: open it from
**Usage and attempt history** to see its ID, provider, model, connection
version, start time and outcome.
An expired lease becomes uncertain when the worker resumes. Cancellation does
not stop a request already submitted to a provider. Use **Reconcile attempt**
in the attempt's panel after its original two-minute lease expires and only
after checking provider records: enter confirmed input/output token counts
and cost in dollars, and acknowledge the check. A confirmed request that was never sent
can be reconciled to zero. Reconciliation records the result and releases the
reservation; it does not issue a new request.

## Rotation, revocation and worker health

Open a connection from the **Provider connections** list and use **Configure
or rotate key** to change connection metadata, allowed models, prices or
credentials. Leave the key blank to retain it. Every saved change
requires validation again; the browser clears entered keys after submission.
The server returns only metadata.

**Revoke connection**, in the same panel, blocks new submissions and erases its current encrypted
credential. Already-authorized requests can still finish and incur cost. Preserve
provider billing evidence for any uncertain attempt. A revoked connection's
historical ledger remains available; create a new connection for future use.

The worker records a throttled heartbeat; the UI marks it stale after 90 seconds.
A heartbeat shows that the worker reached this database, not that an external
provider is healthy. Check worker logs for sanitized failures. Provider errors
and credentials are not logged.

## Upgrade, backup and independent restore

Stop the web process and any standalone unified worker (`pnpm worker`) before the normal
[maintenance procedure](maintenance.md). Backups preserve connection metadata,
encrypted credentials, budgets, attempts, runs and business artifacts. The
application encryption key is a separate deployment secret; the database does
not contain it. Store it securely with your recovery materials.

On a clean restore, provision the same encryption key before starting either
web or worker. A different key cannot decrypt old credentials: enter fresh
provider keys and revalidate connections. Do not simply regenerate the encryption
key on restart. To rotate the deployment encryption key, stop workers, change the
key consistently on web and worker, replace credentials for every retained
connection, and revalidate before enabling paid work. There is no automatic
rewrap utility in this release.

Keep the restored worker stopped while examining an export. Reconcile any
interrupted attempts before retrying; never run the original and restored worker
against separate copies when duplicate provider requests are unintended.

## Verification

`pnpm check` with a disposable database exercises authorization, connection
versions, encrypted storage, budget admission, attempts and recovery. Provider
tests inject HTTP responses and make no paid calls. After `pnpm build`,
`pnpm test:e2e:auth` exercises real browser connection management and reviewed
artifacts with deterministic worker adapters. See [ADR 0025](adr/0025-agent-connections-and-usage-budgets.md)
and the [adapter guide](../modules/agents/src/providers/README.md) for the contracts
and request limits.

`DATABASE_URL=postgres://.../owneverything_test pnpm test:agent-management`
creates two disposable databases and exercises the supported backup/restore CLI
with encrypted credentials, budgets, uncertain attempts, private grants and
approved artifacts. It verifies exact restored state, credential recovery and
explicit retry in a fresh worker process. See the
[recovery proof](../tests/agent-management/README.md) for prerequisites and limits.
