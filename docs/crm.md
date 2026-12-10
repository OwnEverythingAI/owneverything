# CRM workspace

CRM keeps companies, contacts and deals together. The signed-in view searches
saved records on the server, renders compact rows, and loads 50 matches at a
time. Company names, contact names/email and deal names use case-insensitive
literal matching: `%`, `_` and backslashes do not become query wildcards.
Deal searches can also match related company/contact names when the caller has
the corresponding read permission. The stage filter and company filter are
applied before pagination.

The current entity, query and optional filters are encoded in the host's
`view.crm` URL state. Reloading or opening a record panel preserves that context.
This makes a filtered view shareable, but query text is visible in its URL;
workspace-wide search instead retains its query only in memory. Counts show
loaded records, not a total estimate.

## Read and edit records

Click a name to open the shared side panel, then expand it if more room is
needed. Record panels have three tabs. **Overview** edits the record's fields,
including deal owner, close date, probability, source, lost reason and contact
roles, and company or contact profile fields. **Activity** logs notes, calls,
meetings and next steps and shows the paged timeline. **Related** lists a
company's contacts and deals, the records linked from CRM, and, with the
corresponding read permission, Support tickets and Projects that name the
company. On a deal, **Create task** and **Create ticket** create linked work.
Contact and deal records can open their company, and deals can open their
contact. CRM search providers expose these same records through workspace
search.

## Deal list, board and forecast

Deals have **List**, **Board** and **Forecast** views, plus **Pipeline settings**
for people who can publish configuration. The list filters on the server by
stage, owner, close-date range and value range (after choosing a currency), and
**Save view** stores the current filters and layout as a personal view.

The board shows one column per configured stage with each stage's probability,
the count and the per-currency value and weighted value of all matching deals,
not only the loaded cards. Drag a card to another column, or use the card's
stage menu, to save the move with the card's current version. If the deal
changed elsewhere, the card returns to its column and the board reloads. Moving
a deal to the lost stage asks for the required reason first.

Keyboard: `j`/`k` move the list selection, `Enter` opens it, `c` creates a
record, `/` focuses the search and `?` shows the shortcuts. Shortcuts pause
while typing and while a panel, dialog or menu is open.

Creating a company with a domain or a contact with an email first checks for
duplicates and lists any matches; **Create anyway** confirms. Open next steps
assigned to you appear on Home under **CRM next steps**, where you can mark them
done or click a row to open its record. Notes render a small, safe Markdown
subset (paragraphs, lists, emphasis, inline code and web links).

Creation and the row's Edit action use the host's expandable form panel. A compact
save confirmation links to the saved record even when a filter or page excludes it. Company
and contact selectors load bounded options; **Find another company/contact**
searches across all permitted records, and **Load more** continues
the result page. Existing selections resolve independently, including records
outside the first page. A missing read grant preserves an existing related ID
without exposing its name.

Tick rows to act on several records at once. A bar appears above the list with
the actions that apply: bulk edit, add to a list, export, and enrichment for
companies and contacts.

A record panel's **Save** button is available once a field has changed. Edits
preserve registered plugin attributes, require the current record version,
and retain the same retry key when an uncertain submission is retried unchanged.
A version conflict leaves the draft intact; **Reload record** discards that draft
and reads the latest saved record. USD is the supported editable deal currency.
Imported deals in other currencies are readable with their original minor-unit
value; this editor does not convert or rewrite their amount.

**Open full page** shows a record with its activity beside its attributes. There
each field saves when you leave it: a deal's stage, value, owner, expected close,
probability and source, a company's or contact's profile, and custom attributes.
A deal's company, contact and contact roles are edited in the side panel. A
read-only member sees the same values without the controls that change them.

## Pipeline configuration

Deal stages are typed configuration (`crm.pipeline`, ADR 0047). A pipeline is
3–20 ordered stages, each with a key, label, probability percent and category
(`open`, `won` or `lost`). Open stages come first, followed by exactly one
`won` stage (key `won`, 100%) and one `lost` stage (key `lost`, 0%). Without a
published revision the six original stages apply.

Owners with `configuration:publish` use `crm.configuration.get`, `.preview`,
`.publish` and `.revert`. Preview lists removed stages and how many deals each
holds. Publishing or reverting requires a `stageMapping` from every removed
stage that still holds deals to an open stage of the new pipeline; the deals
move in the same transaction with new versions and `crm.deal.changed` events.
Mappings never target won or lost, so configuration cannot start onboarding.
Every revision is immutable and keeps its actor and receipt. Anyone with
`deal:read` reads the current pipeline through `crm.pipeline.get`.

Deals carry `stageKey` (the configured stage) and `stageCategory`. The original
`stage` field remains a compatibility family: the key itself for the six
original stages and `discovery` for added open stages. A writer that sends
`stageKey` must send its family as `stage`. Writers that only send `stage`, or
echo an unchanged `stageKey` from a record they read, keep working.
`crm.deal.won` still fires exactly when a deal enters `won`.

## Deal fields, board totals and forecast

Deals have an owner (a current member), expected close date, probability
override (null uses the stage probability), source, lost reason and contact
roles. A lost reason is required when a deal enters the lost stage. Omitted
new fields keep their stored values on update.

`crm.deal.search` filters on the server by stage, owner (`mine`, `unassigned`
or a member), company, close-date range and value range. A value range needs a
currency, because amounts in different currencies are never compared. Over MCP
the same action is presented for a model
([ADR 0076](adr/0076-tools-presented-for-a-model.md)): 20 deals unless `limit`
is passed, and concise rows (name, company, contact and owner names, stage,
value, close date, `id` and `version`) unless `detail: "detailed"` is. It is
the one way a member's AI client finds deals; `crm.deal.list` stays in the
browser.
`crm.deal.summary` totals the matching deals per stage and per currency, and
`crm.deal.forecast` sums open deals per owner and per expected close month
(plus `earlier` and `undated`) as value and weighted value. Totals are decimal
strings of integer minor units. The forecast is a configured estimate: value
times probability, not a prediction or a commitment.

Personal saved deal views (`crm.dealView.*`) store filters and a list or board
layout for their owner only, with expected versions and retry receipts.

## Companies and contacts

Core owns the shared company and contact rows. CRM stores profile fields beside
them: company domain, industry, size band and address; contact title,
additional emails and phones. Older callers that omit these fields leave them
unchanged. Contact company changes made through CRM are kept as history and
appear on the contact's and both companies' timelines.

Creation accepts `onDuplicate: "reject"`, which fails with `CONFLICT` when a
company has the same normalized domain or a contact shares an email address.
`crm.company.duplicates` and `crm.contact.duplicates` return the matches so a
person can confirm and resubmit with `"allow"`. `crm.contact.merge` moves deals,
roles, activities, participants, links and history from one contact to another
with expected versions on both. The merged contact keeps its ID, names the
surviving contact in `mergedIntoId`, is excluded from search and cannot be
edited.

## Activities, links and the timeline

Activities are notes (Markdown), logged calls and meetings (time, duration,
participant contacts and outcome) and next-step reminders (due date, assignee).
They need `activity:read` or `activity:write` **and** read or write access to
the company, contact or deal they belong to. Managed agents have no access.
Only the author edits or deletes an activity, with an expected version; every
version is retained (`crm.activity.revisions`). The author or assignee
completes a reminder, and open reminders assigned to you are listed by
`crm.reminder.list`.

`crm.deal.createTicket` and `crm.deal.createTask` create a Support ticket or a
Projects task through those modules' public create actions and link it to the
deal in the same transaction. `crm.link.create` links an existing ticket, task,
project, document or Inbox conversation that you can open. Links store only a
record reference.

`crm.timeline.list` merges a record's activities, links and contact company
changes newest first, 25 per page by default, with a keyset cursor. A company
timeline also shows activities on its deals when you can read deals. Linked
records are read live through their module's public `get` action with your own
permissions. Without that module's read permission you see only that a
restricted record is linked; deleted or uninstalled targets show as
unavailable. Tickets and projects that other modules link to a company are not
copied into the timeline.

## Module boundary and authorization

The browser uses `crm.company.get/search`, `crm.contact.get/search`, and
`crm.deal.get/search`, plus the established create/update actions. Queries return
schema-validated results with a nullable ID cursor. They scope rows and joins to
the current organization. Human query callers must still be workspace members;
managed agents cannot use broad CRM query access. Trusted service principals can
use the queries only with the host-issued entity read permission.

Related names are both hidden and excluded from matching without their read
grant. A deal read grant alone does not make a company name searchable. Foreign
or unavailable record IDs return `NOT_FOUND`; browser permission controls do not
replace server authorization. Native plugin contributions remain trusted code.

## Verification

Use a disposable database as described in `CLAUDE.md`:

```sh
pnpm check
pnpm build
pnpm --filter @owneverything/web test:e2e:auth crm-workspace.spec.ts crm-pipeline.spec.ts
```

Integration coverage checks matching, pagination, current membership, tenant
boundaries, related-name permissions, managed-agent rejection and trusted
service access. `apps/web/src/server/crm-pipeline.test.ts` covers pipeline
preview, mapped publication and revert, deal-won firing once, stale board
moves, required lost reasons, filters, per-currency totals and the forecast,
activity authority and versions, timeline paging and restricted ticket
details, duplicate checks, merge and tenant isolation. Browser coverage searches beyond the first 50 companies,
preserves filters across reloads, edits related records, resolves out-of-page
selections, retains drafts on conflict and verifies read-only mobile panels.
`crm-pipeline.spec.ts` drags deals across the board, checks per-currency
totals, stale-move rollback and the lost-reason prompt, pages and edits the
timeline, completes a next step from Home and creates linked tasks and tickets
from a deal.
