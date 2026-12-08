# 0051. Document comments, backlinks and templates

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0011, 0021, 0026, 0027 and 0049. Every ADR 0011 access
  rule and the ADR 0021 editor and storage stand unchanged.

## Context

Teams use Documents every day for briefs, decisions and meeting notes. Three
gaps send that work elsewhere. People discuss a page in Messages because the
page has no comments. A task, ticket or deal cannot show the briefs written
about it, and a page cannot show what links to it. Recurring documents such as
meeting notes are copied by hand from an old page.

Each of these touches private content, so each needs ADR 0011's rule that
every read and write checks live membership and space access, and ADR 0045's
rules for who may change what someone else wrote.

## Options considered

1. **Comments anchored to text ranges with markers in the Markdown.** Familiar
   from office suites. An HTML comment marker in the stored Markdown is HTML,
   which ADR 0021 sends to the source editor, and the rich editor's Markdown
   normalization can move or drop a marker on save. Keeping anchors stable
   would need editor schema work and conflict rules we do not have.
2. **Document-level threads (chosen).** Threads attach to the document, not to
   a position. Nothing in the Markdown changes, so revisions, restore,
   downloads and the source editor are unaffected.
3. **Backlinks by scanning every page at read time.** No new table, but a task
   panel would search every readable document body on each open.
4. **Backlinks stored per revision save (chosen).** A module-owned table holds
   the references in each page's current text, written in the same
   transaction as the revision.
5. **Templates as a separate entity.** A second content type with its own
   versions and grants. Templates as ordinary pages with a flag (chosen) reuse
   the access, revision and restore rules that already exist.

## Decision

1. **Threads and comments.** A thread belongs to one document and is open or
   resolved. A comment is plain text of at most 4,000 characters; a thread
   holds at most 200 comments. Threads are document-level only: there are no
   heading or range anchors and nothing is written into the Markdown. Listing
   returns threads newest activity first in pages of at most 50, with all
   their comments and tombstones in order.
2. **Access follows the document's space exactly.** Reading threads needs read
   access to the document. Starting a thread, replying, resolving and
   reopening need write access to its space (ADR 0011), so workspace viewers
   and private-space viewers read but do not comment, like reactions in ADR
   0045. Checks run in `authorize`, before overrides and receipt replay, and
   again in the handler. Comments never widen access: a grant removed from the
   space hides its threads at once. Comments are for human members only;
   managed agents and services cannot use these actions.
3. **Authorship.** Only a comment's author may edit or delete it, and only
   while they still have write access to the document. Edits and deletes
   require the comment's `expectedVersion`; resolve and reopen require the
   thread's. A stale version is a conflict. Edits record `editedAt` and change
   neither mentions nor notifications. Deletion leaves a tombstone: empty body,
   no mentions, `deletedAt` set, replies still attached, and its unread
   mentions acknowledged. A deleted comment cannot be edited.
4. **Resolution.** Anyone with write access may resolve or reopen a thread.
   Asking for the state a thread is already in changes nothing and publishes
   nothing. A reply to a resolved thread reopens it.
5. **Mentions.** Messaging's notifications belong to channel messages, and
   it has no public action for other modules to create one, so Documents keeps
   its own mention rows and a Home contribution, **Document mentions**,
   instead of reaching into another module. A comment may mention up to 20
   current members, and only members who can already read the document; any
   other ID fails the whole comment. There is exactly one mention row per
   member and comment, the author is never notified of their own mention,
   and a retried request replays its receipt rather than notifying again. The
   Home list shows unread mentions in open threads of documents the reader
   can still open, filtered in the query before pagination, and **Done**
   acknowledges one. There are no email or push notifications.
6. **Backlinks.** On every page revision save, including creation and
   restore, Documents replaces the page's rows in `document_references` with
   the links in its current Markdown. Two link shapes count: a host record
   link with the reserved `recordModule`, `recordType` and `recordId` fields
   (ADR 0026), as a relative path or an `http(s)` URL, and a library link
   `/documents?documentId=<uuid>`. Links in code are ignored, as is a page's
   link to itself, and at most 100 distinct targets are stored per page.
   Storing a reference reads nothing from the target's module, so no table
   is read across modules and no target permission is checked at save. A link
   is an address, not a grant.
7. **Listing backlinks.** `documents.backlink.list` returns documents that
   reference a target, filtered by the reader's current space access before
   pagination. An unreadable document is omitted, never shown as a stub. The
   target record itself is not read, so the list reveals only which readable
   pages contain a link, which their text already shows. A request may name
   two addresses for one record, such as a task's UUID and its identifier.
8. **Where backlinks appear.** A page and its record panel show **Linked
   from**. Through ADR 0049's `recordSections`, Documents adds a **Documents**
   section to task, ticket, deal and company panels. Each section appears only
   when its target module is composed.
9. **Templates.** A page carries a `template` flag, set on creation or with an
   ordinary versioned update; files cannot be templates. **New from template**
   lists template pages in the current space. Creating from a template reads
   it with the caller's own access, copies its current text and substitutes
   `{{title}}`, `{{date}}` (UTC, `YYYY-MM-DD`) and `{{author}}` (the creator's
   member name) once. Unknown placeholders stay as written, and later template
   edits never change pages made from it. The result must still fit 12,000
   characters.
10. **Events.** `documents.comment.changed` carries document, thread and
    comment IDs, versions, thread status and the change (created, edited,
    deleted, resolved or reopened), published in the same transaction. It
    never carries comment text, mention names or document titles.
11. **Browser.** The editor gains a comments side panel with Open and
    Resolved filters, an explicit mention picker listing only readers, a
    Linked from section, a template checkbox in page properties and a
    template picker when creating. Single-key shortcuts work outside text
    fields: **C** opens comments and focuses a new comment, **R** resolves or
    reopens the selected thread, **?** shows the shortcut help. The rich
    editor, its schema and its save behaviour are unchanged.

This is additive plugin API **0.4.17**: new contracts and actions, an optional
`template` field on document records, create and update input, one typed
event, the Documents record sections and a Home contribution.

## Consequences

People can discuss, resolve and find documents where they work, with the same
receipts, expected versions, outbox and access checks as other writes. Losing
access to a space hides its comments, mentions and backlinks immediately.

Comments do not point at a passage, so a thread about a section says so in its
text. Anchors need their own decision covering editor support and what happens
when the passage changes. Deleting is not erasure: receipts and backups still
hold earlier comment text, as ADR 0045 records for messages. Backlinks reflect
links in the current text only, not plain-text mentions of a record or links
in earlier revisions, and a link to a record that does not exist is stored
like any other address. Templates are per space, and placeholders are a fixed
set; richer template variables, cross-space template galleries, comment
search, email notifications and agent comments are future work.
