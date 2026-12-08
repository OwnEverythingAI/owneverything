# 0024. Explicit managed provider adapters

- **Status:** Accepted
- **Date:** 2026-10-28
- **Extends:** ADRs 0022 and 0023. The existing operator-configured onboarding
  draft port remains supported.

## Context

The onboarding workflow must support a workspace choosing a provider and model
without rebuilding its application. An installation may offer several providers,
while ADR 0023 permits one adapter per port. Credentials must be selected by the
trusted worker for each request, not embedded in module code or inferred by a model.

## Decision

The shared `ManagedAgentProvider` contract provides two operations: check a
credential's access to model metadata, and draft an onboarding proposal with
reported input/output token usage. Both receive the selected credentials and
model as arguments. Adapters never read environment variables, store credentials,
or choose a fallback. The original `OnboardingDrafter` contract is unchanged.

Each supported provider has an explicit port using that same contract:
`agents.managed-draft.anthropic` and `agents.managed-draft.openai`. Ordinary
adapter plugins may provide them together; duplicate implementations of either
port still fail composition. The provider identity is an explicit routing choice,
not a universal model API or a change to the port registry. Additional providers
require a reviewed contract and composition change.

The first adapters use fixed HTTPS endpoints, refuse redirects, enforce request
and response limits, and return strictly validated proposals. External requests
remain outside action transactions. Each request is attempted once. Errors exclude
provider messages, request bodies and credentials. Model metadata checks do not
run paid inference and cannot prove inference permissions, balance or future
availability; the product must describe that distinction.

Usage is nullable when the provider does not report it. Anthropic input includes
cache creation and cache reads; OpenAI totals already include cached input and
reasoning output. Aggregate input/output counts support estimates, not invoice
reconciliation. Adapters do not request tools, audio, files, explicit caching or
extended thinking. Model and price selection belong to the caller.

## Consequences

An installation can offer two providers while keeping one adapter per port and
retaining compatibility with existing operator-managed workflows. A workspace
management layer can select credentials and record usage without importing vendor
clients. Adapter tests use injected fetch implementations; no paid calls are
required to verify request shape, limits, error handling or token accounting.

Connection persistence, secret encryption, reservations and administration are
separate management concerns. This addition does not itself expose keys through
browser settings or enable a model call.
