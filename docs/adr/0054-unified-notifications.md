# 0054. Unified in-app notifications

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0002, 0003, 0004, 0007, 0012, 0014, 0027, 0040, 0042, 0045,
  0050, 0051 and 0053.
  Messaging's own notification rows, actions and Home view (ADR 0012) remain;
  this adds a core store beside them.

## Context

Every module that needs to tell a person something has had to invent its own
inbox. Messaging keeps mention and direct-message rows and a Home list (ADR
0012). Customize lets a managed agent leave a proposal for its responsible
person, but nothing tells that person it is waiting (ADR 0040). Ops records
critical alerts that owners only see when they open Ops (ADR 0042). Support
records SLA breaches as events only (ADR 0053). Newer modules hit the same
wall: Calendar reminders show only on Calendar's own Home
view (ADR 0050) and Documents comment mentions keep their own rows (ADR 0051),
because Messaging has no public action for creating notifications and modules
may not import each other (ADR 0002).

ADR 0027 deliberately declined a notification framework "before a second domain
needs one". Several now do. A person should have one place that answers "what
needs me?", one unread count, and one way to quiet a noisy source, without any
module learning about the others.

## Options considered

1. **Messaging owns notifications and exposes a public create action.** Reuses
   existing rows, but makes every module depend on Messaging being installed,
   and Messaging's rows are tied to messages and channel access.
2. **Each module keeps its own rows; the host merges module-contributed Home
   lists in the browser.** No new store, but no shared unread count, ordering,
   paging, dedup or quiet setting; every module re-implements acknowledgement.
3. **Core owns a small notification store and public `workspace.notification.*`
   actions (chosen).** Core already owns members and shared workspace actions
   (ADR 0014). Producers call one action in their own transaction; one Home
   inbox reads one table.

## Decision

1. **Core owns notifications.** A core table holds one row per recipient:
   a source (the installed plugin that produced it), a kind, a single-line
   title of at most 120 characters, an optional single-line summary of at most
   280 characters, a record reference for the deep link, the causing actor for
   audit, a version and an acknowledgement time. Nothing else is stored: no
   free-form content, no copy of the record. Producers write titles that are
   safe for every recipient they name, such as "Ada mentioned you in
   #launch-room", never the message text.
2. **Public actions**, registered by the core workspace plugin:
   - `workspace.notification.create` (`notification:create`): recipients are
     member IDs, at most 100 per call. Non-members are skipped and counted;
     agents and services never receive notifications. A dedup key is unique per
     recipient and source, so a retry or a repeated event produces one row. The
     source must be an installed plugin. Customers can override this action
     (ADR 0003) to drop or reroute kinds without forking a producer.
   - `workspace.notification.resolve` (`notification:create`): a producer
     acknowledges its notifications about given records, or with given dedup
     keys, for example when the conversation was marked read, the message
     deleted or the proposal applied.
   - `workspace.notification.list` and `.count` (`notification:read`): the
     caller's own notifications only, unread or all, filtered by source and
     kind, keyset paged newest first by creation time then ID. Muted sources are
     excluded unless asked for.
   - `workspace.notification.acknowledge` (`notification:read`): own only;
     idempotent by ID, or version-checked when `expectedVersion` is supplied.
   - `workspace.notification.acknowledgeAll` (`notification:read`): own unread
     notifications from unmuted sources, or one source, through the newest one
     the member saw, so a notification that arrives during review stays unread.
   - `workspace.notification.preference.get/set` (`notification:read`): a
     personal quiet setting that mutes whole sources. It is versioned, hides
     the source from the inbox and badge, and never deletes or skips storage.
   Every own-only action requires a person with live membership. Every change
   publishes `workspace.notification.changed` with IDs only, in the same
   transaction.
3. **`notification:create` is service-only.** No browser role holds it, so a
   person cannot notify arbitrary members through the HTTP API. Trusted server
   code calls the core helpers `createNotifications` and `resolveNotifications`,
   which invoke the action inside the producer's transaction with that
   permission added for the one call. Installed plugins are trusted code
   (ADR 0007); the helper is not a sandbox. The action is not agent-invocable,
   so no MCP credential can call it. A composition without the core workspace
   plugin, such as a module's unit tests, skips notifications.
4. **Notifications never grant access.** Opening one goes through the host
   record panel and the target module's own action, which rechecks access. A
   recipient who can no longer read the record keeps the stored title, and the
   panel shows the module's unavailable state. Producers choose recipients who
   can read the record at creation; that is their responsibility, not core's.
5. **Delivery is in-app only.** Email and push belong behind a future
   `notifications.channel` capability port (ADR 0023). No port is defined and no
   adapter exists in this slice, and the browser makes no sound and requests no
   desktop permission.
6. **Producers migrate additively.** Each keeps its existing rows and views:
   - Messaging creates one notification per mention or direct-message recipient
     (kinds `mention` and `direct`), keyed by message, in the send transaction.
     Its own Done, Mark all read and message deletion resolve the unified rows;
     its inbox query hides rows already acknowledged in the unified inbox
     through a core SQL predicate, so one acknowledgement clears both lists.
     The Messaging Home list keeps reading message text through current channel
     access, which the unified store intentionally does not hold.
   - Customize notifies the responsible person when a managed agent saves a
     task proposal (`agent-proposal`), once per saved proposal version, and
     resolves it when the proposal is applied or withdrawn.
   - Ops notifies current workspace owners when a critical alert opens or
     reopens (`critical-alert`), once per firing, with the alert title as the
     summary. Sender text stays in Ops.
   - Calendar reminders (`reminder`) are created by a service-only
     `calendar.reminder.deliver` action registered as a once-a-minute core
     scheduled job (ADR 0053), which runs in the existing outbox worker. A
     reminder is due from the occurrence start minus its offset until the
     occurrence ends, so it arrives about one tick late at most; an
     occurrence that ended while no worker ran is skipped. Recipients are the
     organizer while they can read the calendar and member attendees who have
     not declined. The dedup key names the event, occurrence date and offset.
     Calendar's Home view keeps computing due reminders itself.
   - Documents creates one `comment-mention` notification per mentioned
     reader and comment, titled with the commenter's name and summarised with
     the document title, never the comment text. Deleting the comment or Done
     under Document mentions resolves it, and the Document mentions list hides
     rows acknowledged in the unified inbox. Resolving a thread does not, since
     reopening it restores its mentions in Documents.
   - Support notifies the assignee when a ticket is created for them or
     reassigned to them by someone else (`assigned`, once per ticket version)
     and when the SLA sweep records a breach (`sla-breach`, once per ticket and
     target). Unassigned tickets notify nobody; the summary is the subject.
7. **Browser.** A host-owned web contribution, `@owneverything/host/notifications`,
   adds a Notifications page and a Home "Inbox" view that merges every source.
   It filters by status, source and kind, acknowledges one item, selected items
   or all, supports `j`/`k` to move, Enter to open and `e` to mark done, pages
   with a cursor, and edits the quiet setting. A new optional `WebModule.badge`
   contribution lets the host show the unread count on the rail; the host polls
   it every 30 seconds while visible and on focus, navigation and an explicit
   refresh event. It is a count, never a permission.

## Upgrade contract

This is additive plugin API **0.4.19**: the `workspace.notification.*` actions,
the `notification:read` and service-only `notification:create` permissions,
`calendar.reminder.deliver` with the service-only `calendar:remind`, the
`workspace.notification.changed` event, contract schemas in
`@owneverything/contracts`, the core helpers above, `workspaceMembersWithRole`,
and the optional `WebModule.badge` with `BADGE_REFRESH_EVENT`. An append-only
core migration adds `workspace_notifications` and
`workspace_notification_preferences`. Existing notification rows are not
backfilled; they stay in their modules' lists. Hosts grant `notification:read`
to every role; customer role maps that omit it keep working without an inbox.

## Consequences

Any plugin can reach a person through one call without depending on another
module, and a person has one inbox, one count and one quiet setting. The store
is per workspace in the same Postgres database, so self-hosted and managed
installations behave the same, and backups include it.

Titles are stored text: a title written while the recipient had access remains
readable after access is lost. Producers keep titles short and generic for that
reason. There is no retention policy yet; acknowledged rows accumulate until
one is defined. There is no per-kind muting, digest, snooze, email, push,
desktop notification, real-time transport or notification for agents. The
badge and inbox poll through the ordinary authorized action API.
