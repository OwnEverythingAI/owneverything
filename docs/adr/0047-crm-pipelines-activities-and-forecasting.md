# 0047. CRM pipelines, activities and forecasting

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0007, 0009, 0014, 0015, 0026, 0027 and 0036. The deal-won
  handoff of ADR 0009 is unchanged.

## Context

CRM stores companies, contacts and deals (ADR 0007), but deals move through six
hard-coded stages, nobody can record what happened with a customer, and there
is no estimate of what the pipeline is worth. Teams need to rename and reorder
stages, set win probabilities, log notes, calls and meetings, keep next steps,
and see linked support and project work beside a record.

Three constraints shape the design:

- `crm.deal.won` drives onboarding (ADR 0009). Existing subscribers and
  customer overrides read `stage === "won"`. Moving to a configured pipeline
  must not change when that event fires or what an override sees.
- Companies and contacts are core-owned shared records (ADRs 0007 and 0014).
  Other modules read their IDs and names; CRM may not turn them into
  CRM-private tables.
- Tickets, tasks, documents and captured mail belong to other modules. CRM may
  reach them only through their public actions (ADRs 0002 and 0036), and a CRM
  timeline must not reveal a ticket to someone who cannot read tickets.

The plugin API must also stay additive in this release: plugins that declare
`^0.4` keep composing, and old callers that send the original deal fields keep
working.

## Options considered

1. **Free-form stage strings in the existing `stage` field.** Simplest, but the
   output type of `stage` widens from six values to any string, which breaks
   readers and lets a custom "won" stage bypass overrides that test
   `stage === "won"`.
2. **A configured `stageKey` beside a compatibility `stage` family.** The
   pipeline is typed configuration under ADR 0015. Deals store both the
   configured key and the original six-value family. Old readers keep a valid
   value; new readers use the key and category.
3. **Pipelines as CRM rows edited directly.** No preview, audit or revert, and
   a second configuration mechanism next to ADR 0015.

For activities and timelines:

1. **A global activity index in core.** Useful eventually, but no second
   domain needs one yet, and it would copy other modules' content into core.
2. **CRM-owned activities and CRM-owned record references.** CRM stores its
   own notes, calls, meetings and reminders, plus references to other modules'
   records that someone linked from CRM. Display details are read live through
   the target module's public `get` action with the caller's own permissions.

## Decision

Option 2 in both cases.

### Pipeline configuration

1. `crm.pipeline` is a configuration key (schema version 1) whose content is an
   ordered list of 3–20 stages: `key`, `label`, `probability` (integer percent)
   and `category` (`open`, `won`, `lost`). Open stages come first. There is
   exactly one `won` stage, keyed `won` with probability 100, and exactly one
   `lost` stage, keyed `lost` with probability 0. Categories are explicit so a
   later schema version can allow several terminal stages without changing
   readers. With no published revision, the hard-coded default is the original
   six stages with probabilities 10/25/50/75/100/0.
2. Owners with `configuration:publish` preview, publish and revert through
   `crm.configuration.*`. Every revision is immutable and audited by core's
   revision store. Preview reports removed stages and how many deals are in
   each. Publication and revert require a mapping from every removed stage that
   still holds deals (and any unknown key found on stored deals) to an **open**
   stage of the new pipeline. The mapped deals move in the same transaction,
   each with a version increment and a `crm.deal.changed` event. A mapping can
   never move a deal into `won` or `lost`, so configuration never fires the
   onboarding handoff. Revert validates the earlier content against today's
   schema and applies the same mapping rule.
3. Deals keep the existing `stage` column as the **compatibility family**: the
   key itself for the six original stages and `discovery` for added open
   stages. A new `stageKey` holds the configured key and `stageCategory` its
   category. Writers may send `stageKey`; when they do, `stage` must equal its
   family, so an override that checks `stage === "won"` sees every move to won.
   A writer that sends only `stage`, or echoes back the stored `stageKey`
   unchanged from a record it read, keeps the deal's current key when the
   family is unchanged and otherwise moves to that original key, which must
   exist in the current pipeline. Read-only output fields (`stageCategory`,
   `mergedIntoId`) are accepted and ignored on input, so a record read and sent
   back still validates.
4. `crm.deal.won` fires exactly as before: when a create or update enters the
   `won` family from any other family. Its payload is unchanged.
5. The pipeline is read through `crm.pipeline.get`. It is configuration only;
   there is no separate override point in this slice. Plugins that need other
   rules keep overriding `crm.deal.create`/`crm.deal.update`.

### Deal fields and forecast

6. Deals gain an owner (a current workspace member), expected close date,
   optional probability override (null means the stage probability), source,
   lost reason and contact roles (`champion`, `decision_maker`,
   `economic_buyer`, `influencer`, `technical_evaluator`, `end_user`,
   `blocker`, `other`). A lost reason is required when a deal enters the lost
   stage. On update, an omitted new field keeps its stored value, so old
   callers do not erase data they do not know about.
7. `crm.deal.summary` totals the deals matching the list filters per stage and
   per currency. `crm.deal.forecast` sums open deals per owner and per expected
   close month, per currency, as value and weighted value (value × effective
   probability, rounded to the minor unit). Totals are decimal strings of
   integer minor units because sums can exceed JavaScript's safe integer range.
   Currencies are never added together or converted. The forecast is labeled a
   configured estimate, not a commitment.
8. Saved deal list views are CRM-owned personal filters with the semantics of
   ADR 0027 (owner-only, versioned, retry-safe, results always queried live).
   A shared core view store is deferred; two domains now use the pattern, so
   it is a candidate for a later decision.

### Companies and contacts

9. Core keeps owning `companies` and `contacts`. CRM adds CRM-owned profile
   tables keyed by the shared record: company domain, industry, size band and
   address; contact title, additional emails and phones. Record schemas gain
   these fields as always-present outputs and optional inputs. Contact company
   changes made through CRM are appended to a history table.
10. Creation can ask the server to reject likely duplicates (`onDuplicate:
    "reject"`): a company with the same normalized domain, or a contact sharing
    any normalized email address. The browser shows the matches and resubmits
    with `"allow"` after explicit confirmation. The default stays `"allow"` for
    existing callers.
11. `crm.contact.merge` moves CRM-owned references (deals, contact roles,
    activities, participants, links and history) from one contact to another
    atomically with expected versions on both. The source row is kept and marked
    as merged, so its ID still resolves and points to the surviving contact.
    Merged contacts are excluded from search and cannot be edited.

### Activities, timeline and links

12. Activities are CRM-owned records on a company, contact or deal: Markdown
    notes, logged calls and meetings (when, duration, participant contacts,
    outcome) and next-step reminders (due date, assignee, completion). They use
    new `activity:read`/`activity:write` permissions **and** require the
    subject's own read or write permission. Only the author edits or deletes an
    activity; each edit stores a retained revision. The author or the assignee
    completes a reminder. Human callers must be current members; managed agents
    have no activity access.
13. CRM stores references from a CRM record to tickets, tasks, projects,
    documents and Inbox conversations. A reference is created when CRM creates a
    ticket or task from a deal (`crm.deal.createTicket`/`createTask`, atomically
    through the target module's public create action, as Inbox does in ADR 0036)
    or when someone links an existing record, which is validated through the
    target's public `get` action with their own permissions.
14. `crm.timeline.list` merges, newest first with keyset paging, a record's
    activities, its references and contact company changes. A company timeline
    also includes activities on its deals when the caller can read deals.
    Reference details are read live through the target module's public `get`
    action, inside a savepoint, with the caller's permissions. Without the
    target permission an entry shows only that a restricted record is linked;
    a missing or uninstalled target shows as unavailable. No other module's
    content is copied into CRM.
15. Open reminders assigned to the viewer surface on Home through CRM's Home
    contribution. The Home contract gains an optional `order` so a module can
    place its view after others without changing the composition order.

## Consequences

Teams can shape the pipeline without a build and see who owns what, what is
expected to close and what happened last. Old plugins and callers keep working:
the original deal fields keep their meaning, deal-won fires as before, and
every schema change is an optional input or a new output field.

We now maintain a compatibility `stage` family beside `stageKey`. It should be
removed at the next breaking plugin API boundary, after which `stageKey` and
`stageCategory` are the only stage fields.

A company timeline shows only work linked from CRM. Tickets and projects that
other modules link to a company are listed live under the record's Related
tab, but Documents and Inbox expose no company filter yet, so their
company-linked records appear only after someone links them from CRM. Adding
additive company filters to those list actions is a follow-up.

The forecast uses configured probabilities, not a statistical model. There is
no currency conversion, quota, territory, multi-pipeline support or automatic
activity capture from email or calendars. Reminders do not send notifications.

## Upgrade contract

Plugin API **0.4.21** is additive. Run the new CRM migration before serving the
application; it adds `stage_key` (backfilled from `stage`) and the deal fields,
creates the profile, history, activity, reference and saved-view tables, and
leaves existing rows valid. Grant `activity:read` to roles that should see CRM
activity and `activity:write` to roles that may log it; the reference host
grants both to owners and editors and `activity:read` to viewers. Plugins that
read `deal.stage` keep working but should move to `stageKey` and
`stageCategory` before the next breaking boundary.
