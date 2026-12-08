# Find and inspect workspace records

Use **Search** in the top bar, or **Control/Command + Shift + K**, to open the
workspace search panel. Enter a title or phrase, narrow to a source if needed,
and load another page within that source. Search works against saved server
records rather than the first page of a browser list.

The reference workspace currently searches:

| Source | Matches | Results |
| --- | --- | --- |
| Companies | Company name | Permitted workspace companies in ID order |
| Contacts | Name/email and permitted company name | Workspace contacts in ID order |
| Deals | Deal name and permitted company/contact names | All stages in ID order |
| Projects | Project name/description and permitted customer name | All project statuses in ID order |
| Tasks | Task title/description and project name | All permitted projects, including completed tasks; due-date order |
| Tickets | Ticket subject/description | Permitted workspace tickets in ID order |
| Messages | Message text, including replies | Current accessible conversations, newest first |
| Documents | Title and page body | Current accessible spaces in ID order; file contents are not searched |

Each source loads independently. A temporary failure in one source does not hide
another source's results. Counts show loaded results, not an estimated total.
Opening a result closes search and opens its module-owned record panel, retaining
the page underneath. An unsaved document stays mounted while inspecting another
record. Document previews are read-only; **Open in Documents** opens the full
editor. File downloads use the existing authorized download action.

Search text, results and pagination cursors remain in memory. They are not
written to the URL, browser storage or a global search index. Direct record links
contain only addresses and recheck access when opened. Private documents are
filtered by current space ownership/grants before pagination, so inaccessible
records do not consume a page slot or reveal a title. Losing a grant removes the
document from a subsequent query and prevents opening its direct link.

## Adding a source in a native plugin

The optional `WebModule.search` array contains providers with:

- `key`: a unique module-local identifier;
- `title`: the displayed source name;
- `permission`: a permission declared by the module's manifest;
- `search({ query, limit, cursor?, actions })`: a callback that calls the module's
  public query action and returns `WorkspaceSearchPage`.

Each page contains `rows` with `reference`, `title`, `description`, and a nullable
`nextCursor`. A reference must target a record type in the same module's
`records` contribution. The host rejects malformed pages, duplicate references,
undeclared permissions and duplicate provider keys. Current limits are 200 query
characters, 20 rows per provider request, 500 description characters and 4,000
cursor characters. Cursors are opaque to the host and validated by the module.

The server action owns tenant isolation, resource authorization, literal query
escaping, ordering and pagination. Browser permission filtering is only a
presentation aid. Never search a client-side cache of another user's records or
import another module's storage. A customer plugin uses the same provider and
record contracts as built-in modules. Native providers remain trusted build-time
code; this is not an isolation boundary for arbitrary browser code.

See [ADR 0030](adr/0030-module-owned-workspace-search.md) and the implementation in
CRM, Projects, Support, Documents and Messaging for concrete examples. See the
[CRM guide](crm.md) for linked customer records and large-list browsing.

## Verification

With the disposable database described in `CLAUDE.md`:

```sh
pnpm check
pnpm build
pnpm --filter @owneverything/web test:e2e:auth workspace-search.spec.ts
```

Tests cover customer provider composition, result validation, multiple sources,
pagination, stale responses, partial failures, private-space grant/revocation,
literal wildcard characters, keyboard/mobile use and preserving document drafts.

## Editing a record safely

Task, CRM, ticket, and memory entry edits and message reply drafts
report unsaved state to the host panel. Closing, Escape, browser Back and following
a related record offer **Keep editing** or **Discard changes** within the sidebar.
Expansion keeps the draft. Saving must finish before leaving; failed saves keep
the inputs and retry key. Local record reloads also ask before replacing a draft.
Browser refresh and external links use the browser's native unload warning.
Drafts are held in memory, not autosaved to storage.

Native editors receive the optional `RecordPageProps.draft` port. Call
`report({ dirty, pending })` as editor state changes, and await `confirmDiscard()`
before replacing a local draft. A successful unrelated action must not clear
another editor's dirty flag. See [ADR 0031](adr/0031-record-draft-navigation.md).

Other module decisions use the optional `confirm({ title, message,
confirmLabel?, cancelLabel? })` presentation port. The returned boolean is a user
choice, not authority to bypass an action's checks. The reference host shows an
expandable sidebar; Escape, close and leaving the requesting application cancel.
Documents use it for draft replacement, and Agents for proposal discard and
provider revocation. See [ADR 0032](adr/0032-host-confirmation-panels.md).
