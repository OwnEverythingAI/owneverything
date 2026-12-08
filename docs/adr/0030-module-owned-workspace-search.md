# 0030. Module-owned workspace search

- **Status:** Accepted
- **Date:** 2026-10-29
- **Extends:** ADRs 0026 and 0027 with an optional search presentation contract.

## Context

A heavily used workspace must find records across installed applications without
fetching every row into the browser. Each module owns different access rules and
search semantics. A host-owned database query or index would duplicate those
rules and couple the shell to business storage.

## Decision

Native web modules can contribute named search providers. Each declares a title,
a manifest-declared read permission, and a search callback receiving the host's
action client, bounded query, page limit and optional opaque cursor. The callback
calls its module's public server query and returns bounded record references,
titles, short descriptions and a continuation cursor. Contributions use the same
contract whether first-party or customer supplied.

The host owns a keyboard-accessible search panel, provider selection, independent
loading/error states and pagination. It never reads module tables. Opening a
result delegates to the record-navigation port and retains the underlying page.
Queries and returned content remain in memory, not URL state or browser storage.
The initial query is limited to 200 characters, each provider page to 20 results,
and cursors to 4,000 characters. Late responses cannot replace newer queries.

Composition rejects duplicate provider keys and undeclared permissions. Result
references must name a record type contributed by the same module. These checks
keep native contributions coherent; native code remains trusted. Permission
checks in the browser only hide unavailable providers. Every server query and
record read rechecks its own current authority. Searching one module grants no
access to another module, private document space or managed-agent resource.

There is no shared full-text index, background indexing service, global ranking,
cross-module SQL, or cached authorization decision. Providers expose their
documented matching rules and stable pagination. Broader indexing can be added
behind these contracts if real scale measurements justify it.

## Verification

Provider composition and result validation cover customer modules, duplicate
keys, malformed pages and invalid record targets. Browser checks cover multiple
providers, pagination, a stale-response race, partial failures, keyboard opening,
record navigation and mobile layout. New module queries include live-membership,
tenant and resource-access tests where applicable.
