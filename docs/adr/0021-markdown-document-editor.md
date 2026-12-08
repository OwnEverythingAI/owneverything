# 0021. Markdown document editing

- **Status:** Accepted
- **Date:** 2026-10-28
- **Supersedes:** ADR 0011 decision 5's plain-text-only page presentation. Its storage limits, file handling and access controls remain in force.

## Context

A textarea makes pages feel like forms. Writers need inline formatting, Markdown
shortcuts, lists, and slash commands without managing separate blocks. Rebuilding
selection, composition, paste, and undo behavior directly on contenteditable would
create an unnecessary browser compatibility burden.

## Decision

Use the MIT-licensed Tiptap editor in Documents, with pinned dependencies and a
module-owned schema and command catalog. Load its rich editor on demand. The
server continues storing strings through the existing versioned actions; page
strings are now interpreted as Markdown, and page downloads use `.md`.
No schema migration, HTML storage, cloud editor service, or collaboration server
is required. Existing revision bytes are unchanged.

Support paragraphs, headings 1–3, bold, italic, strike, code, links, lists,
checklists, quotes, and dividers. A source editor preserves Markdown outside that
schema (HTML, images, tables, and headings 4–6); these documents must not be
silently normalized through the rich editor. Unsupported plain-text clipboard
content is inserted literally. Rich HTML paste is restricted to the editor schema.
Remote images and uploaded files are never rendered. Source remains available
for exact text editing. Rich edits normalize Markdown syntax when saved.

Saving stays explicit with a visible dirty state and a keyboard shortcut.
Expected-version conflicts retain the local draft and report the action error.
A page save creates one immutable revision. Reload and document navigation warn
before discarding unsaved edits. Drafts are held in memory, not local storage.

## Consequences

The 12,000-character limit includes Markdown syntax. Browser and source editing
use the same save, access-control, retry-key, revision and restore actions.
Existing text containing Markdown punctuation may now render as formatting;
source editing and downloads retain access to the stored text. The supported
schema and slash command catalog are explicit extension points in the module
source; server customizations continue using ordinary action overrides.

Tables, media blocks, nested pages, collaborative cursors and automatic merging
remain separate work. Browser tests cover the actual editor, persistence,
conflicts, read-only access and Markdown downloads.
