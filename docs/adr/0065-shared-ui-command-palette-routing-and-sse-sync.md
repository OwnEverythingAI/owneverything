# 0065. Shared UI primitives, command palette, full-page/peek routing, and scale-to-zero SSE sync

- **Status:** Accepted
- **Date:** 2026-12-07
- **Extends:** ADR 0002 (Module isolation), ADR 0004 (Postgres outbox for events), ADR 0026 (Workspace record contributions), ADR 0029 (Transient panel presentation), ADR 0030 (Module-owned workspace search), ADR 0063 (Scale-to-zero control plane boundaries)

## Context

Core modules (`modules/projects`, `modules/crm`, `modules/documents`) currently implement forms with explicit Save buttons, modal-only record dialogs (`WorkspaceRecords`), native `<select>` filter toolbars, and manual refetch/refresh cycles. Meanwhile, ADR 0062 Personal AI Connections update workspace state over `POST /api/mcp`, leaving open browser tabs stale until reload. Continuous polling or always-open WebSockets would prevent single-tenant machines from sleeping (ADR 0063).

## Options considered

1. **Per-module custom components and short-interval polling.** Preserves zero new dependencies, but duplicates popovers, drag-and-drop, tables, and rich editors across modules and wastes compute polling idle tabs.
2. **Adopt a full utility-CSS/component-library rewrite.** Replaces existing visual tokens and requires rewriting every module surface at once.
3. **Add `@owneverything/ui` on existing CSS tokens with TanStack Query + visibility-gated SSE (chosen).** Keeps existing visual tokens (`packages/host/src/styles.css`), isolates shared browser primitives, and pushes live invalidations without blocking scale-to-zero sleep.

## Decision

Option 3:

1. **`@owneverything/ui` (`packages/ui`) leaf UI package:** Provides token-styled, accessible headless primitives (`Combobox`, `Popover`, `FilterChipBar`, `DataTable` over `@tanstack/react-table`, `SortableList` over `@dnd-kit/core`, `MarkdownEditor` over Tiptap via `@owneverything/ui/editor`, `ToastProvider`, `AutosaveIndicator`, and `useOptimisticMutation`). `.dependency-cruiser.cjs` permits `modules/*`, `packages/host`, `apps/*`, and `templates/*` to import `@owneverything/ui`, while forbidding `packages/ui` from importing `modules/*`, `@owneverything/core`, `@owneverything/host`, `@owneverything/mcp`, `@owneverything/testing`, or apps.
2. **TanStack Query client cache & optimistic auto-save:** `packages/host` wraps the workspace shell in `QueryClientProvider` and `ToastProvider`. Discrete property mutations can commit optimistically with idempotent retry keys and `expectedVersion` conflict rollback, while long-form text edits debounce auto-save.
3. **Scale-to-zero-safe SSE (`GET /api/events`):** `packages/host` exposes an authenticated `text/event-stream` endpoint publishing lightweight invalidation hints (`{ organizationId, module, entity, id, kind }`, never record content) backed by in-process event emission and Postgres `LISTEN/NOTIFY` (`owneverything_invalidations`) for multi-process worker-to-web parity without Redis. Browser clients connect only while `document.visibilityState === "visible"` and user activity is recent (auto-closing when backgrounded or after an idle timeout and reconnecting + invalidating stale queries on return/focus), preserving scale-to-zero sleep in both managed cloud and self-hosted Docker Compose.
4. **Full-page detail routes + non-blocking Side-Peek Drawer:** Extend `@owneverything/core/web` (`RecordNavigation.openFullPage`, `RecordPageProps.presentation`, `WebRecordContribution.fullPage`) with module-native full-page detail routes (`/$module/$recordType/$recordId`) while upgrading `WorkspaceRecords` from a blocking modal (`showModal()`) to a non-blocking right-side Peek Drawer (`show()`) with 1-click expansion to full page and deep-link compatibility (`?recordModule=...`).
5. **Unified `Cmd+K` Command Palette:** Upgrade `WorkspaceSearch` (`Cmd+K`, retaining `Cmd+Shift+K` compatibility) into a keyboard-navigable palette combining module `WebSearchContribution` providers, workspace/module navigation, `WebCommandContribution` module commands, and contextual full-page record actions.

## Consequences

- Browser modules share consistent popovers, tables, editors, and live updates without violating ADR 0002 module isolation.
- Self-hosted Docker Compose installations require no extra services, using existing Postgres `LISTEN/NOTIFY`.
- Module migrations to optimistic auto-save must preserve `expectedVersion` conflict handling so concurrent teammate or AI edits are never silently overwritten.
