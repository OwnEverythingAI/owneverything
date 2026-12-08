# 0003. Plugins are the customization contract

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

The central promise is software a customer can change and still keep updating.
Forking makes changing easy and updating hard. Configuration alone makes
updating easy and changing too limited. We need a middle path that is the
default for customers, for the engineering team working on their behalf, and
for our own capabilities.

## Options considered

1. **Fork per customer.** Every customer repo is a fork; upgrades are merges.
   Conflicts grow with every customization and never shrink.
2. **Configuration only.** Safe upgrades, but customers hit the ceiling fast and
   fork anyway.
3. **A plugin API with versioned extension points.** Customizations are
   plugins that declare which API version they target. The platform is a
   dependency, not a fork. Forking remains possible as an escape hatch.

## Decision

Option 3. Specifically:

- **Modules and plugins are the same mechanism.** The CRM and projects
  capabilities are plugins that ship in the box. A customer's "post to chat
  when a deal is won" is a plugin that does not. One manifest format, one
  loader, one set of extension points.
- **Extension points are explicit and enumerated.** Initially: event
  subscriptions, action handlers, schema extensions on shared entities, UI
  slots, scheduled jobs, and routes. Anything not on the list is unsupported.
- **The plugin API is semantically versioned.** A plugin declares the range it
  supports. Platform upgrades within that range are safe by contract. A major
  version bump is explicit work.
- **Plugins live in the customer's repository**, alongside their configuration.
  The platform is a versioned dependency. Upgrading is a dependency bump plus
  the test suite.
- **Core changes are the last resort.** When no extension point fits, add the
  extension point upstream so the next customer does not need a fork.

## Consequences

- Our own capabilities must be built through the public plugin API. If they
  need a back door, customers will too, and the API is wrong.
- Every extension point is a maintenance commitment and needs tests that
  exercise a sample plugin through it.
- Upgrade tooling can report exactly which extension points changed between
  versions, which is the basis for safe automated upgrades.
- A plugin scaffolding command and a local test harness are first-release
  work, not polish.
- Forking is documented as supported but discouraged, with the consequences
  for upgrades stated plainly.
