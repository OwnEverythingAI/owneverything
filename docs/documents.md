# Documents

The document library uses the workspace sidebar for accessible spaces, with a
local space-name filter, a collapsible **Favorites** list, and a nested
collapsible **Pages** tree (`parentId` / `position`) with drag-to-reorder/nest
and keyboard-accessible move controls. The main pane also keeps a compact
searchable list of pages/files with loaded counts and explicit pagination.
Search and folder filters query the selected space on the server and promote
matching sub-pages whose parents are hidden. Space and record access remain
enforced by the existing actions; the sidebar is navigation, not an access grant.

Selecting a space shows its library: a search field, a folder filter and one
row per document. Opening a page replaces the library with a page bar
(breadcrumbs, revision and save state, page actions) above the page itself; the
space name in the breadcrumbs, or the selected space in the sidebar, returns to
the library. The space header and its create actions stay available in both
states.

**New space**, **Create a page or upload a file**, and **Manage access** use the
host's expandable side panels. Draft inputs remain mounted when a panel expands,
and pending writes block dismissal. Creation retries retain the same key for
unchanged input after a lost response. **New page** remains the quick path into
the full document editor. Existing document edits still require an explicit
discard before switching spaces or leaving the app.

Documents is an independently installable plugin with a browser library at
`/documents`. It stores editable Markdown pages and files in shared or private
spaces, with immutable revision history and restore.

## Use the library

1. Create a space. **Workspace** spaces are readable by all current members and
   writable by owners/editors. **Private** spaces start with just their creator.
2. Create a page or upload a file (at most 5 MiB). An optional folder is a flat
   label, such as `Onboarding`. Type in the search or folder field and the
   list follows as you type: search filters titles and page contents on the
   server; folder filtering uses the exact label.
3. Open a document to edit, download, view revisions, or restore older content.
   Restore adds a revision rather than deleting history. Concurrent edits fail
   with a conflict. Your unsaved draft stays in the editor; copy it or its Markdown
   source before reopening the document to load the current version.
4. For a private space, its owner can grant current members read or edit access,
   or remove that access. Workspace viewers always remain read-only. Workspace
   owners cannot inspect another person's private documents without a grant.

Optional company, project, and support ticket links can be selected when creating a
page or file. Document edits can update those links and folder labels. Referenced records must be in the
same workspace and the caller must be permitted to read them. Projects and Support
are optional; links to them require their enabled public actions. Linking a document
does not grant anyone access to it. There are no public sharing links.

Download pages as Markdown (`.md`) and files in their original bytes. Raster
images uploaded to a page (`png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`, up to 5 MiB)
are served inline behind space authorization via `GET /api/document-files/<id>`;
all other extensions (including `.svg` and `.html`) are forced as downloads with
`nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`. Search does
not extract text from PDFs or other uploads. Current page text is limited to
500,000 characters. There is no collaborative cursor or simultaneous merge;
version conflicts protect saved work.

## Writing pages

Use **New page** (or `+` beside a page in the sidebar to create a sub-page) to
open a blank page with its title selected, or open an existing page from the
library. Click directly into the title or page to write, and optionally set an
icon or cover banner. A floating bubble menu appears on text selections for
bold, italic, strikethrough, inline code, links, and inline comments. Left-gutter
`+` and `⋮⋮` block handles insert blocks or drag-reorder top-level blocks in a
single undoable step. Type `/` at the start of a paragraph or after whitespace to
insert headings, lists, checklists, quotes, GFM callouts (`> [!NOTE]`), toggles
(`<details><summary>...</summary>`), syntax-highlighted code blocks, GFM tables,
table of contents (`[[toc]]`), internal uploaded images, or dividers. Escape
dismisses the menu.

Markdown shortcuts work as you type: `# `, `## `, `### `, `- `, `1. `,
`> `, and fenced code. Inline `**bold**`, `*italic*`, and backtick code
format in place. Paste plain Markdown or drag/paste raster images to insert
them. Standard undo/redo and bold/italic keyboard shortcuts work inside the editor.

Edits auto-save after 2,500ms of inactivity (`revisionMode: "auto"`, coalescing
same-author auto-saves within 5 minutes while incrementing the document version),
paused automatically whenever a workspace dialog is open. Use **Save checkpoint**,
**Save changes**, or **⌘/Ctrl+S** to record an explicit `"checkpoint"` revision.
The editor reports unsaved changes and warns before leaving a modified page.
Failed saves retain your draft. Properties and revision history are collapsed to
keep the writing surface clear. Read-only members see formatted content without
editing controls; task checkboxes are disabled for them and in the read-only
**Document** panel, while links, mentions and embeds stay usable.

**Markdown source** offers exact text editing. Pages containing arbitrary HTML,
remote images, or heading levels 4–6 open in source mode to avoid losing
unsupported content. Arbitrary HTML and remote images are never rendered. Rich
editing normalizes Markdown syntax; opening a page preserves the original body.
The 500,000-character limit includes formatting syntax; an oversized draft
stays editable but cannot be saved until shortened.

The rich editor delegates to `@owneverything/ui/editor` via
`modules/documents/src/rich-text-editor.tsx` and `editor-commands.ts`. Keep the
schema, source fallback, documentation and browser tests aligned when extending
supported content.

## Comments, mentions and shortcuts

Open **Comments** in a document's top bar, or press **C** while focus is outside
the page text and text fields. Select text and click **Comment** in the bubble
menu (or press **⌘/Ctrl+Shift+M**) to start a quote-anchored inline thread;
`anchorQuote`, `anchorPrefix`, and `anchorSuffix` are stored on the thread
record without altering Markdown text. Open threads highlight their matching
passage in the editor, and deleted passages display an "Original passage removed"
badge. Document-level threads without an anchor remain supported. Members who can
edit the space start threads, reply, and **Resolve** or **Reopen** them; select
a thread and press **R** to do the same. A reply reopens a resolved thread.
Read-only members see the threads but cannot comment. Press **?** for the
shortcut list.

You can edit or delete only your own comments. A deleted comment leaves a
"Comment deleted" placeholder and its replies stay. Edits do not notify anyone
again. Comments are plain text of up to 4,000 characters, 200 per thread.

**Notify** lists only members who can already read the document; mentioning
anyone else fails. Each mentioned person gets one entry under **Document
mentions** on Home until they choose **Done**, the thread is resolved, the comment
is deleted or they lose access to the space. The mention also appears in the
workspace-wide [Notifications](notifications.md) tab on Home, with the commenter's name and
the document title but never the comment text; choosing Done in either place
clears both. There are no email or push notifications, and Documents does not
post into Messages.

## Backlinks

Link to a task, ticket, deal, company or another document from a page, and the
link becomes a backlink when you save. Use the address shown while a record
panel is open (it contains `recordModule`, `recordType` and `recordId`) or a
library link such as `/documents?documentId=<id>`. Both relative paths and full
`http(s)` addresses work; links inside code are ignored.

A page shows **Linked from** with the pages that link to it, and task, ticket,
deal and company panels show a **Documents** section. Only documents you can
currently open are listed. Backlinks follow each page's current text: removing a
link and saving removes the backlink; restoring an older revision restores its
links. A link never grants access to the page or the record.

## Templates

Under **Page properties**, check **Offer this page under New from template in
this space**, then save. **New from template** (or **Start from** in **Create a
page or upload a file**) creates a page from a template in the current space.
`{{title}}`, `{{date}}` (UTC, `YYYY-MM-DD`) and `{{author}}` (your member name)
are filled in once when the page is created; other `{{…}}` text stays as written.
Later changes to the template do not change pages made from it. Templates are
ordinary pages with the same access, revisions and restore.

## Installation and extension points

The default browser/server composition includes Documents. For a custom host:

- Add `@owneverything/mod-documents/web` to the `defineWebHost` module list
  (`apps/web/src/modules/enabled.ts` in the reference installation).
- Install `@owneverything/mod-documents/server` in the server composition after any modules
  whose link actions you use. It depends only on core and contracts.
- Explicitly grant `documents:read` and `documents:write` in the host role map.
  The built-in module also requires a current user membership and enforces its
  workspace role. Service/agent access is not enabled by these permissions alone.
- Run core migrations and `migrateDocuments` before starting the new build.
  `pnpm auth migrate` runs the default composition, including Documents.

Action families: `documents.space.*`, `documents.document.*` (including
`documents.document.move` from ADR 0067), `documents.revision.*`,
`documents.file.*`, `documents.link.list`, and, from
plugin API 0.4.17 ([ADR 0051](adr/0051-document-comments-backlinks-and-templates.md)),
`documents.comment.*`, `documents.thread.resolve`,
`documents.backlink.list` and `documents.template.list`. Comment actions are for
human members; mutations take retry keys, and edits, deletes and resolution take
expected versions. `documents.comment.changed` carries IDs, versions, thread
status and the kind of change, never comment text. The web module adds
`recordSections` for `projects/task`, `support/ticket`, `crm/deal` and
`crm/company`. The
sharing member picker uses core's `workspace.member.list` (`member:read`), and
company links use `workspace.company.list` (`customer:read`); see ADR 0014.
Use `platform.actions.describe()` to inspect input/output schemas. Mutations
require retry keys and updates require expected versions. The shared schemas are
exported by `@owneverything/contracts`.

Customer plugins may override actions through the standard plugin API. The built-in
`authorize` hook still runs before an override and before replaying a receipt. It
must not perform writes; mutation authorization may acquire transaction locks.
Document events contain IDs only. A subscriber is not automatically authorized to
read private document content.

## Storage, backup and restore

Postgres stores metadata, page bodies, grants, and base64 file revisions. File
storage grows by roughly 4/3 of the binary payload, plus each retained revision.
Every write, revision and outbox event commits together. There are no files on
local application disk and no object-store credentials to provision.

Normal action requests remain capped at 64 KiB. Configure the trusted proxy to
allow up to 7 MiB for `/api/document-files`, enforce request rate limits, and disable
caching on all authenticated endpoints. That endpoint accepts only the three
`documents.file.*` actions, with the same session and origin checks as normal
business actions. The server separately enforces the 5 MiB decoded file limit.

Back up the full application database with the matching build and auth secret:

```sh
pg_dump --format=custom --file=workspace.dump "$DATABASE_URL"
# Restore into a newly created, empty disposable database first.
pg_restore --exit-on-error --dbname="$RESTORE_DATABASE_URL" workspace.dump
```

Use secret-managed connection variables, not committed credential files. Verify
sign-in, private-space denial, current file downloads, old revision downloads, and
page restoration on the restored installation before relying on the backup.
Backups contain private documents and credentials; retain them under the same
access controls as the database. Revisions have no automatic retention cleanup.

The browser supports individual downloads. Bulk export, deletion, nested folder
ACLs, ownership transfer, and real-time collaboration are subsequent work. Before
revoking a private-space owner's membership, have that owner grant another editor
access if the content needs to stay in use. Removing and later restoring workspace
membership preserves prior space grants.

## Verification

Use a disposable database; existing integration tests clear outbox tables:

```sh
DATABASE_URL=postgres://owneverything:owneverything@localhost:5432/owneverything_test pnpm check
pnpm build
pnpm test:e2e
DATABASE_URL=postgres://owneverything:owneverything@localhost:5432/owneverything_test pnpm test:e2e:auth
```

## Notifications

Comment mentions create `comment-mention` notifications through the core
`workspace.notification.create` action (ADR 0054) in the comment's
transaction, one per mentioned reader and comment. Deleting the comment resolves
them in the [Notifications](notifications.md) tab on Home. Resolving a thread
leaves them in place until acknowledged. Documents never depends on Messaging.
