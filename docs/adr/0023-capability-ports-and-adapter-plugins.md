# 0023. Capability ports and adapter plugins

- **Status:** Accepted
- **Date:** 2026-10-28
- **Extends:** ADRs 0003, 0004, 0018 and 0022. Event, action, persistence and
  module isolation decisions are unchanged.

## Context

The platform will integrate with many external services: model providers,
email, file storage, chat tools and line-of-business systems. Customers must be
able to choose their own vendor for a built-in capability without forking a
module, and plugin authors must be able to ship that choice as an ordinary
plugin package.

Plugins can already *add* integrations: a trusted server plugin subscribes to
bus events and calls public actions (ADR 0020's onboarding plugin). They cannot
*replace how a built-in capability is fulfilled*. The first external call, the
onboarding agent's model request (ADR 0022), shows the gap. Its `AgentProvider`
interface is private to the agents module, its only adapter is fixed to one
vendor, it reads process environment variables in place, and a customer can
only substitute it by writing their own worker loop.

Every further integration written the same way becomes a later migration, and
the plugin API is a versioned public contract (ADR 0018), so the mechanism
should be settled before many integrations depend on it.

## Options considered

1. **Keep per-module provider interfaces.** No new API. Each module invents its
   own injection, configuration and readiness checks; customers cannot swap a
   vendor through `plugins.json`.
2. **Ports and adapters at the integration edge.** Contracts declare capability
   ports; plugins provide adapters; modules resolve them at call time. One
   mechanism for every integration. Persistence stays as decided in ADR 0006.
3. **Ports everywhere, including persistence.** Repository interfaces in front
   of Drizzle. Hides the transaction that same-transaction outbox publication,
   expected versions and receipts depend on, for no second adapter in sight.
4. **A general integration framework first** (credential vault, sync engine,
   webhook router). Designed before the second real integration exists, so its
   shape would be guessed.

## Decision

We adopt option 2.

1. **Ports live in `@owneverything/contracts`.** `definePort<Adapter>(key,
   stability)` declares a typed capability. A port is shaped by what a use case
   needs (for example "draft an onboarding handoff"), never by one vendor's API.
   Keys use the consuming plugin's prefix. A port is `experimental` until a
   second real adapter exists; until then its interface may change in an
   additive plugin API release, and the change is called out in the changelog.
2. **Adapters are plugins.** A plugin declares the port keys it implements in
   its manifest's `provides` list and calls `ports.provide(plugin, port,
   adapter)` from `install`. An undeclared port is rejected. A port has at most
   one adapter per installation; providing it twice fails composition, so a
   customer swaps a vendor by composing a different adapter plugin, not by
   overriding one. First-party adapters follow the same rule as customer ones.
3. **Configuration is injected by the composition root.** Adapters receive
   their settings when constructed. Adapter code does not read process
   environment or files. An adapter whose configuration is absent does not
   provide its port.
4. **Consumers resolve adapters at call time** with `ports.get(port)` and treat
   a missing adapter as "capability not configured". They must not resolve
   during `install`, so composition order does not matter.
5. **External calls stay outside transactions.** Adapters that reach external
   services are called from workers or post-commit bus subscribers, never from
   action handlers or authorizers. Inbound webhooks are driving adapters: they
   verify the request and call ordinary actions with a host-trusted service
   principal (ADR 0020); they do not write tables.
6. **Out of scope:** persistence (ADR 0006 is unchanged), module-to-module
   integration (the bus and public actions, ADRs 0004 and 0014), per-organization
   credential storage, and shared retry or sync infrastructure. Each will get its
   own ADR when a real integration needs it.
7. The first port is `agents.onboarding-draft`, consumed by the agents worker
   and readiness display. The existing Anthropic adapter becomes the
   `agents-anthropic` plugin, configured from the reference composition root.
   `runAgentOnce` now requires its adapter argument; the reference worker
   resolves it from the platform's port registry.

This is additive plugin API **0.4.3**. Manifests gain an optional `provides`
list, recorded in the API snapshot. The `install` context gains `ports`; test
harnesses that call `install` directly must pass a `PortRegistry`.

## Consequences

A customer replaces a built-in integration's vendor by installing an adapter
plugin through `plugins.json` and leaving the first-party adapter out of the
composition. Modules no longer embed vendor clients or read credentials, and
each new integration has one documented place to start.

Ports are trusted, in-process server code like every plugin; providing a port
grants no permissions and does not sandbox the adapter. The registry does not
check that an adapter honors its port's limits, so each port documents them and
consumers keep validating adapter output as untrusted.

We commit to keeping stable ports compatible within a plugin API boundary, to
introducing every new external integration behind a port, and to promoting a
port to stable only after a second real adapter has used it.
