# 0069. Cross-module live embeds, record mention chips, and in-app AI workflows

- **Status:** Accepted
- **Date:** 2026-12-07
- **Extends:** ADR 0002 (Module isolation), ADR 0026 (Workspace record contributions), ADR 0051 (Document comments, backlinks and templates), ADR 0062 (Personal AI connections and operational authority), ADR 0065 (Shared UI primitives, command palette, full-page/peek routing, and scale-to-zero SSE sync), ADR 0066 (Linear-grade issue tracking), ADR 0067 (Notion-grade documents), ADR 0068 (Attio-grade CRM)

## Context

ADRs 0065–0068 established live workspaces for Projects, Documents, and CRM with unified routing, SSE invalidation, rich Markdown editing, and extensible record views. However, cross-module work still required switching tabs or pasting raw URLs: Documents could not embed live Projects or CRM views, inline links lacked live metadata and hover peeks, and common cross-module flows—turning a doc checklist into issues, confirming CRM enrichment across lists and records, and promoting doc knowledge into Business Memory—had no first-class UI paths. Adding these capabilities must preserve strict module isolation (ADR 0002), viewer-scoped action authorization (ADR 0062), and plain-Markdown portability (ADR 0021 / ADR 0051).

## Options considered

1. **Direct cross-module component imports and bespoke storage formats.** Importing Projects or CRM React components directly inside Documents or introducing proprietary JSON document wrappers breaks `.dependency-cruiser.cjs` isolation rules, leaks CSS into Node composition checks, and breaks MCP/Markdown export portability.
2. **Host-mediated `WebEmbedContribution` + `RecordMentionProvider`, canonical Markdown syntax, and action-backed workflow dialogs (chosen).** Extends `@owneverything/core/web` and `@owneverything/host` with lazy, permission-gated embed views and lightweight record resolvers; stores embeds as sanitized GFM+ `:::embed{...}` blocks and cross-record mentions as standard workspace Markdown links; and implements cross-module workflows through the viewer's own `ActionClient`.

## Decision

Option 2:

1. **Host-Mediated Live Embeds (`WebEmbedContribution` & `EmbedRenderer`):**
   - Extended `@owneverything/core/web` with `WebEmbedContribution` (`viewKey`, `title`, `permission`, optional `validateConfig`, lazy `component`, and optional `pickerComponent`) and `EmbedRenderer` (`packages/host/src/embeds/embed-renderer.tsx`).
   - `composeModules` validates `viewKey` slugs (`/^[a-z][a-z0-9-]{0,79}$/`), uniqueness within a module, and declared manifest permissions while keeping `modules/*/src/web.tsx` free of top-level `.css` imports via `React.lazy(...)` + `<Suspense>`.
   - `EmbedRenderer` enforces `filterEnabledModules`, permission checks, prototype-key stripping (`__proto__`, `constructor`, `prototype`), `validateConfig`, and React `ErrorBoundary` isolation, degrading disabled or unauthorized embeds to status cards without throwing.
   - Projects contributes `projects/issues` (list/board layouts with live SSE invalidation); CRM contributes `crm/records` and `crm/list`.
   - `@owneverything/ui/editor` adds the `EmbedBlock` Tiptap node (`:::embed{module="..." view="..."}\n{...}\n:::`), `/embed` slash command, `EmbedPickerDialog`, and `allowEmbeds` validation in `needsMarkdownSourceEditor` (8 KiB JSON cap, depth/key limits, source-mode fallback for malformed directives).

2. **Cross-Record `@` and `[[` Mention Chips (`RecordMentionProvider` & `RecordMention`):**
   - Extended `WebRecordContribution` with an optional lightweight `resolve` hook implemented across Projects (`task`, `project`), CRM (`company`, `contact`, `deal`, `custom-record`), Documents (`document`), and Memory (`entry`).
   - `@owneverything/host` provides `buildRecordMentionAdapter` (`packages/host/src/records/mention-adapter.tsx`), which queries enabled search providers concurrently (skipping `documents` on empty queries to satisfy `SearchDocuments` validation), caches resolved chips under `[reference.module, "record-mention", reference.type, reference.id]` so `useLiveSync` SSE invalidation refreshes mounted chips, and opens targets in the Side-Peek Drawer or full-page route (`Cmd/Ctrl`-click).
   - `@owneverything/ui/editor` stores mentions as standard Markdown workspace links (`[Title](/documents?documentId=<uuid>)` or `[Title](/<module>?recordModule=...&recordType=...&recordId=...)`), preserving `modules/documents` `extractReferences()` backlinks and `CommentAnchors` `leafText` offsets (`renderText` returns the visible label), while rendering interactive `.oe-record-chip` pills with `@floating-ui/react` hover peeks.

3. **Three In-App AI-Native Workflows:**
   - **Document to Projects Issues (`DocToIssuesDialog`):** Extracts unchecked checklists, list items, or lines/sentences from a page or bubble-menu selection (ignoring fenced code, `:::embed`, and `[[toc]]`), creates linked tasks via `projects.task.create` with per-row retry keys and `references`, and optionally appends clickable task links back into the document within the 500,000-character body limit.
   - **CRM Record & List Enrichment (`EnrichConfirmDialog`):** Preserves existing single-click `Enrich` buttons on CRM records and bulk bars while adding `AI Enrich`, `Enrich list`, and `Enrich selected` confirmation flows (capped at 50 entries per batch, domain override for single records, server-resolved domains on list entries, and `queued`/`skipped`/`failed` outcome tallies), plus an optional `agents:manage`-gated autonomous agent research trigger (`agents.run.trigger` with paused-profile guards and Approvals Inbox enforcement per ADR 0062).
   - **Document to Business Memory (`PromoteToMemoryDialog`):** Promotes a page or selection into `memory.entry.create` with `CreateMemoryEntry` bounds validation (`1..200` title, `1..20,000` body), `scopeId: null` enforcement for `workspace` scope, `sourceKind: "manual"`, `sourceRef: "/documents?documentId=..."`, and a toast shortcut to open the created Memory entry.

## Consequences

- Modules remain strictly isolated (`@owneverything/ui` stays a pure browser leaf package and `modules/*` never import each other or `@owneverything/host`).
- Browser links and `:::embed{...}` directives act strictly as untrusted addresses; every render, metadata resolution, and workflow action executes under the viewer's own authorized `ActionClient`.
- All rich cross-module artifacts degrade gracefully to standard Markdown links and fenced directives in source view, MCP reads, and exports.
