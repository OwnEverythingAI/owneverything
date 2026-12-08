# 0026. Workspace record contributions

- **Status:** Accepted
- **Date:** 2026-10-28
- **Extends:** ADRs 0003 and 0013. Server authorization, persistence and module
  isolation remain unchanged.

## Context

The browser contract contributes a module page and contextual navigation. A
workspace-wide composer, connected records and expandable detail panels need
to open a record without importing its module or duplicating its business logic.
Projects and Support are the first two consumers. Customer modules must use the
same extension point without modifications to the host shell.

## Decision

1. A record reference contains a module name, a module-local type and an opaque
   record ID. It is a navigation address, never proof of access. References are
   validated at the host boundary, and each record action validates its own ID.
2. A web module may declare named record contributions. Each supplies a title
   and React component receiving the reference, the existing action client,
   record navigation and a change notification callback. Duplicate record types
   fail composition. Contributions remain trusted, build-time browser code.
3. The host implements the record-navigation port. Modules receive it through
   their props; they do not import the host, router or another module. The host
   owns panel geometry, expansion, focus, dismissal and URL/history integration.
   The module owns loading, content, edits and business-specific errors.
4. A panel reference and presentation are encoded in reserved URL search fields
   alongside existing page context. Opening a record preserves the page, and
   expansion preserves the mounted form. Direct links and browser history work
   without an in-memory copy of the record. Missing contributions show an
   unavailable state without importing a disabled module.
5. Contributions load records through authorized actions. The host never reads
   module tables or accepts record data or access rights from a URL. A missing
   or inaccessible record does not reveal cached content. Read-only users can
   inspect authorized records without acquiring write permission.
6. Successful edits notify the host. A monotonic revision lets mounted pages
   refresh their own queries while preserving selection and filters. This is a
   browser invalidation signal, not a replacement for durable events or a
   general client cache. External updates still require refresh and expected
   versions protect writes.
7. Standalone module pages may continue to use their local detail implementation
   when the optional navigation port is absent. Existing web modules remain
   compatible. New creation flows can be migrated separately; no generic form
   engine, repository abstraction or remote plugin runtime is introduced.

## Upgrade contract

The optional browser contributions are additive. New read actions for record
resolution are additive and recorded in the generated API snapshot. Existing
action schemas and native-plugin trust semantics are unchanged. Browser
composition tests exercise a customer contribution through the same registry
as built-ins; navigation tests cover invalid and disabled targets, history,
expansion and restoration of the underlying view.

## Consequences

The same record can be opened from its own list, a related app, or a future
conversation without cross-module imports. A panel is a presentation adapter
over existing business actions. Isolating untrusted custom code remains a
separate execution contract and decision.
