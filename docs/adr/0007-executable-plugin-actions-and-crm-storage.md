# 0007. Executable plugin actions and CRM storage

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

The shell composes module pages, but customer customization needs a stable
behavioral contract before business records become persistent. Browser event
handlers must not become the business API. Humans, agents, and integrations
need the same validated operations and consistent retry behavior.

## Decision

1. **Explicit server contributions.** Built-in and customer plugins expose a
   manifest, install function, and optional owned migrations. The customer
   composition root pins and orders contributions. Unknown/incompatible
   manifests, duplicate actions, and ambiguous overrides fail startup.
2. **Named actions.** Each action declares its input/output schemas, permission,
   mutation status, and description. Discoverable JSON Schemas form a future
   API/MCP surface. The first transport is an operator CLI, not a public API.
3. **One selected override per action.** An installed plugin may wrap or replace
   a named action using the same contract. It may invoke the default once.
   Input/output validation and invocation permission checks remain in core.
   No implicit last-plugin-wins behavior or arbitrary global hook chain.
4. **Atomic execution.** Mutations execute in a Postgres transaction with their
   outbox events and an action receipt containing actor, result, and timestamp.
   Every mutation requires a workspace-scoped idempotency key. Retries with the
   same actor, action, and parsed input return the original result; mismatches
   fail. Concurrent retries serialize through a transaction advisory lock.
   Read actions run in read-only transactions. Agents are explicit actors.
5. **Shared records.** Core owns companies (customers) and contacts (people).
   CRM owns deals. Relations include organization ID in their foreign keys.
   Updates require an expected version. Currency uses integer minor units and
   a three-letter code, never floating-point money.
6. **Small schema extensions.** Plugins register optional, namespaced attribute
   schemas per entity. JSON attributes store those values alongside records.
   Unknown keys and invalid values fail writes. No generic object builder or
   custom-field indexing engine yet. Larger extensions use plugin-owned tables
   and append-only migrations. Disabling a plugin does not delete its data.
7. **Hosting parity.** Self-hosted and managed installations run the same
   platform and plugin build. The initial production topology is one customer
   deployment and database per installation. Shared-database multi-tenancy,
   including RLS and untrusted-code isolation, is a separate future decision.

## Trust boundary

Plugins are reviewed, trusted server code, not sandboxed extensions. A plugin
with a database transaction can issue SQL; the runtime is not a defense against
malicious installed code. Built-in handlers enforce organization scope, and
composite foreign keys prevent cross-organization references. Installation and
plugin update approval belong to the deployment owner.

Principal/permissions must come from a trusted identity adapter, never request
JSON. The CLI runs with operator database access and explicit environment
context. It is not authentication. The web shell remains a demo until a session
adapter, workspace membership checks, and scoped authorization are implemented.
No unauthenticated persistence HTTP endpoint is introduced.

## Upgrade contract

This advances the pre-1.0 plugin API from 0.1 to 0.2 because the deal-won payload
and executable action vocabulary change. Existing ^0.1 plugins fail clearly.
`crm.deal.markWon` was a manifest placeholder; use `crm.deal.update` with stage
`won` and an expected version. The won event now contains dealId, customerId,
valueMinor, and currency; actor identity remains in the envelope.

Migrations use independent core/plugin journals, verify applied checksums,
reject code downgrades with unknown migrations, and execute as one maintenance
job before the new application starts. Never edit applied migrations or delete
plugin tables on uninstall. Backups and tested restore are part of deployment.

## Consequences

A customer can supply a policy override and typed fields without changing CRM
source. Real database tests exercise retries, isolation, stale updates, and
rollback. UI/API/MCP adapters can delegate to the same runtime later.

Receipts retain original mutation results and actor identity indefinitely in
this slice; retention and sensitive-field policy must be chosen before real
customer use. External side effects must use outbox subscribers, not transaction
handlers. The durable Projects handoff, authentication, UI adapters, and release
artifact packaging remain separate implementation milestones.
