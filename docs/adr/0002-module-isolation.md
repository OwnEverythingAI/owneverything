# 0002. Module isolation

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

The first release is a modular monolith: one deployable, several business
capabilities. Customers must be able to run a subset of capabilities, for
example projects and onboarding while keeping an external CRM. Capabilities
must also be extractable into separate services later if scale demands it.
Both goals fail the moment two capability modules depend on each other
directly, and that coupling creeps in quickly if it is not enforced.

## Options considered

1. **Convention only.** Document the rule and rely on review. Erodes within
   months.
2. **Enforced boundaries inside a monolith.** A lint rule in CI forbids
   cross-module imports. Modules communicate only through core and contracts.
3. **Separate services from day one.** Maximum isolation, but operational cost
   a lean team should not pay before it has users.

## Decision

Option 2. The dependency rules are:

- `packages/contracts` depends on nothing in this repository.
- `packages/core` depends only on `contracts`.
- `modules/*` depend only on `core` and `contracts`. Never on another module.
- `apps/*` may depend on anything; they are the composition layer.

Modules interact with each other exclusively through:

- **Shared entities** owned by core (organization, person, customer, project
  reference, document reference).
- **Events** published and consumed via the core event bus.
- **Actions** declared in a module's manifest and invoked through core.

`pnpm check:boundaries` enforces these rules and is required in CI.

## Consequences

- A capability can be disabled by configuration and nothing else breaks.
- A customer who keeps an external CRM installs an adapter module that
  populates core's customer entity. Other modules never know the difference.
- Shared entities must be designed carefully because every module leans on
  them. Changes to them are platform-level changes with their own ADRs.
- Some duplication between modules is accepted as the price of independence.
- Extracting a module into its own service later means replacing in-process
  calls to core with network calls behind the same interfaces, not rewriting
  the module.
