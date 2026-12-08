# 0067. Notion-grade documents: nested page tree, coalesced auto-save, rich blocks, authenticated inline images, and quote-anchored comments

- **Status:** Accepted
- **Date:** 2026-12-07
- **Supersedes:** ADR 0021's 12,000-character body limit, explicit-save-only restriction, and restricted block schema; ADR 0051's document-level-only comment anchor clause
- **Extends:** ADR 0002 (Module isolation), ADR 0011 (Team access and document spaces), ADR 0021 (Markdown document editing), ADR 0051 (Document comments, backlinks and templates), ADR 0065 (Shared UI primitives and scale-to-zero SSE sync)

## Context

ADRs 0021 and 0051 established canonical GFM Markdown document storage (`documents.body`), immutable revisions, space-scoped access grants, comments, backlinks, and templates. However, Documents remained capped at 12,000 characters, required manual clicks to save every edit, arranged documents in a flat list without parent/child nesting or custom ordering, omitted inline comment anchors, and relied on a static formatting bar with limited block types.

## Options considered

1. **ProseMirror JSON storage with CRDT rooms and custom inline comment markup.** Breaks Markdown portability for agents, MCP tools, search, and downloads, introduces stateful sync servers incompatible with scale-to-zero Postgres deployments, and pollutes document text with inline anchor markers.
2. **GFM+ Markdown canonical storage with coalesced auto-save, fractional-indexed page trees, external quote+prefix+suffix comment anchors, and `@owneverything/ui/editor` rich blocks (chosen).** Keeps Postgres `documents.body` as clean GFM+ Markdown, adds additive schema/contract extensions (`PLUGIN_API_VERSION = "0.5.0"`), reuses `documents.file.*` for authenticated inline raster images, and builds all rich editing UX cleanly inside `@owneverything/ui/editor` and `modules/documents`.

## Decision

Option 2:

1. **500,000-Character Body Limit & Payload Caps:** Raised `DOCUMENT_BODY_MAX_LENGTH` to `500_000` across contracts and template expansion. Standard `/api/actions` and `POST /api/mcp` requests remain capped at 64 KiB, while JSON payloads up to 2 MiB are accepted specifically for `documents.document.create` and `documents.document.update`.
2. **Coalesced Auto-Save & Explicit Checkpoints (`revisionMode`):** Added `revisionMode: "auto" | "checkpoint"` and `updatedAt` on `document_revisions`. Explicit saves (`"Save changes"`, `"Save checkpoint"`, `Cmd/Ctrl+S`, file updates, and restores) always append a `"checkpoint"` revision. Auto-save (`revisionMode: "auto"`, 2,500ms inactivity debounce, paused while any `<dialog open>` is active) coalesces consecutive same-author `"auto"` edits within 5 minutes onto the latest auto-save revision (never overwriting version 1) while always incrementing `documents.version` for optimistic concurrency.
3. **Nested Page Tree (`parentId`, `position`, `icon`, `cover`, `documents.document.move`):** Added same-org/same-space parent foreign key (`documents_parent_space_fk`), base-36 fractional indexing (`position`), page `icon`, and validated `cover` metadata (`color`, `gradient`, or internal `/api/document-files/<uuid>` image). `documents.document.move` validates cycle-free same-space moves and updates sibling ranks transactionally without bumping sibling versions.
4. **Rich Editor Extensions (`@owneverything/ui/editor`):** Added opt-in support for GFM Callouts (`> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]`), Toggles (`<details><summary>...</summary>...</details>`), syntax-highlighted Code Blocks with language selector and Copy button, Table of Contents (`[[toc]]` / `[toc]`), strict UUID-validated internal images (`/api/document-files/<uuid>`), `@floating-ui/react` selection Bubble Menu, left-gutter `+` / `⋮⋮` block drag handles, and anywhere-in-line `/` triggers while preserving existing `TaskCanvas` defaults. `needsMarkdownSourceEditor` rejects unsafe HTML attributes, inner tags, and remote images so source fallback remains lossless and XSS-safe.
5. **Authenticated Inline File Route (`GET /api/document-files/$id`):** Serves safe raster images (`png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`) inline and all other files (including `.svg` and `.html`) as `application/octet-stream` attachments with `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, and `Content-Security-Policy: default-src 'none'; sandbox`, enforcing live space/membership authorization via `documents.document.get` and `documents.file.download`.
6. **Quote-Anchored Inline Comments:** Added nullable `anchorQuote`, `anchorPrefix`, and `anchorSuffix` on `document_comment_threads` (never stored inside Markdown and never published on the event bus) plus `Mod-Shift-M` / Bubble Menu capture, ProseMirror inline highlight decorations for open threads and the active selected thread, and orphan detection (`"Original passage removed"`).

## Consequences

- Documents remain 100% portable Markdown in Postgres, exports, MCP tools, and search while delivering a Notion-grade editing and tree navigation experience.
- Client edits serialize on a per-document FIFO mutation queue and update in-place via `onDocSynced` without remounting the Tiptap editor, preserving cursor position and undo history across auto-saves.
- All new editor primitives live in `@owneverything/ui/editor` as opt-in extensions, keeping `TaskCanvas` and strict ADR 0002 module boundaries intact.
