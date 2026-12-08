# 0050. Team calendar

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0002, 0003, 0004, 0007, 0011, 0014, 0023, 0026, 0027,
  0029 and 0043. Adds plugin API 0.4.16 (additive).

## Context

Teams using the workspace keep meetings, deadlines and reviews in an outside
calendar, so the projects, deals, tickets and documents those meetings are
about live in one tool and the meetings in another. Projects already shows a
deadline calendar of task due dates, but tasks are not meetings: they have no
time of day, attendees or recurrence.

A calendar has its own hard parts. Time zones and daylight-saving changes make
"every Monday at 09:00" a wall-clock rule, not a fixed interval. Personal
calendars are private in the same way private document spaces are (ADR 0011).
Calendar apps expect a subscription URL that works without a session, which is
a credential in a link. And people expect reminders, which in this platform
must not become a hidden notification service.

## Options considered

1. **Extend the Projects deadline calendar.** No new module, but meetings would
   become tasks with fake due dates, Projects would gain attendees and time
   zones, and installations without Projects would get no calendar.
2. **Sync with an external provider first.** Useful to teams that already live
   in a hosted calendar, but every privacy, authority and retention rule would
   depend on a vendor's model, and there would be no calendar for self-hosters
   who want to own their data.
3. **An optional Calendar module with its own storage, a read-only feed, and a
   named port for later synchronization.** Owns the data and rules here, gives
   calendar apps a read-only view, and leaves provider sync behind a boundary.

## Decision

Option 3: an optional `calendar` module (`@owneverything/mod-calendar`).

1. **Calendars.** Each workspace has one team calendar and each member one
   personal calendar, created on first use by `calendar.calendar.ensure` (safe
   to repeat; unique indexes keep one of each). The team calendar is visible to
   every current member; owners and editors add events and only workspace
   owners rename it. Personal calendars are private by default. Their owner may
   make one visible to the workspace (read only) or grant named members `view`
   or `edit` in the ADR 0011 style: only the owner changes sharing, sharing
   replaces the whole grant list with an expected version, a viewer role never
   writes through an `edit` grant, grants of removed members are retained but
   confer nothing, and **workspace ownership grants no implicit read**.
2. **Events.** Title, Markdown description (rendered from tokens without HTML),
   all-day flag, location text, organizer, attendees and links. Times are
   entered as wall-clock values in the event's IANA zone; the module stores
   those values, the zone, and the UTC instants of the first occurrence and of
   the end of the series. All zone arithmetic on the server goes through Intl
   with an explicit zone; date-only arithmetic uses calendar dates. The server
   never does date math in its local time. Events and occurrences last at most
   31 days.
3. **Recurrence.** None, daily, weekly on chosen weekdays (including the start
   date's weekday) or monthly on the start date's day of month (shorter months
   are skipped), each with an optional inclusive `until` date. A repeat keeps
   its wall-clock time across daylight-saving changes and its exact duration;
   a skipped local time moves forward across the gap and an ambiguous one takes
   the first occurrence. Exceptions are individual overrides keyed by the
   occurrence's original local date: cancel it, or change its title, location
   or times (moved at most 31 days). Overrides are stored rows, not a rule
   language. There are no `RRULE` strings, `BYSETPOS` or yearly rules.
4. **Reading ranges.** `calendar.event.range` expands occurrences overlapping a
   window of at most 62 days, on readable calendars plus events the caller
   attends, bounded to 1,000 events and 1,000 occurrences with an explicit
   `truncated` flag. Expansion happens in the read transaction; no
   materialized occurrence table is kept.
5. **Authority.** Mutations require current membership. Calendar editors (team
   calendar for owners and editors; personal calendar owner; `edit` grantees)
   create, change and delete events; an event's creator keeps editing it while
   they can still read its calendar. Attendance is a per-event read grant:
   invited members can read that one event (not its calendar) and accept,
   tentatively accept or decline **their own** attendance, including viewers,
   because answering is not editing. CRM contacts attend by reference and have
   no response. Agents and services cannot use calendar actions in this slice.
   Checks run in `authorize`, before overrides and receipt replay (ADR 0011).
6. **Writes.** Every mutation has a retry key and a receipt; updates, deletes,
   occurrence changes, sharing and responses take expected versions (attendance
   has its own version per attendee); outbox events are published in the same
   transaction and carry metadata only: `calendar.event.changed`,
   `calendar.attendance.changed`, `calendar.calendar.changed` and
   `calendar.feed.changed`. They are typed (`defineEvent`), so automations
   (ADR 0043) can react to them.
7. **Links.** An event links up to ten projects, deals, tickets and documents
   by ID. Each new link is checked through its module's public read action
   (`projects.project.get`, `crm.deal.get`, `support.ticket.get`,
   `documents.document.get`) with the caller's own permissions; an absent
   module fails clearly. Links kept from the stored event are not rechecked.
   Readers see a link's title only when that action lets them read it; a link
   never grants access. New member and contact attendees are checked against
   current members and core contacts (`person:read`).
8. **Reminders.** An event may set an in-app reminder offset. Messaging exposes
   no public action for creating notifications, so reminders are shown by the
   Calendar Home contribution while due; there is no email, push or background
   delivery, and the UI says so.
9. **Export and feeds.** `calendar.calendar.export` returns a read-only `.ics`
   of one readable calendar (60 days back to a year ahead, recurring events
   expanded, at most 2,000 occurrences and 2 MiB). A member may also issue a
   per-calendar subscription token (`calendar:feed`), rotate it or revoke it,
   following ADR 0039: 32 random bytes with an `oe_cal_` prefix, returned once
   through `secretResultFields` so it never reaches a receipt, stored only as a
   SHA-256 hash, one active token per member and calendar, versions for
   rotation and revocation, and the hash erased on revoke. `GET
   /api/calendar/feeds/<token>.ics` is public-by-token: the host binds the
   workspace, a service-only read action (`calendar:serve`) rechecks the
   member's current membership, role grants and calendar access, and serves
   exactly that calendar (never invitations from others). Requests with a body,
   more than 30 requests per token per hour and every other failure return the
   same 404.
10. **Future synchronization.** `calendar.provider` is declared as an
    experimental port (ADR 0023) for later provider adapters, which would run
    in workers. No adapter ships and no action uses it in this slice.
11. **Browser.** Month, week and agenda views with keyboard shortcuts (`t`,
    `n`/`p`, `m`/`w`/`a`), an event record panel with attendance controls and
    occurrence cancellation, creation in the host's transient panel and editing
    in the record panel, calendar settings (appearance, export, subscription
    link, sharing), a Home contribution of reminders, today's and the next
    seven days' events, and a distinct module icon. Drag to move is not
    included: it would need occurrence-aware moves with version handling for
    little gain over the form, so it is left out rather than faked.

## Consequences

Owners of a self-hosted or managed installation get a calendar whose data,
privacy rules and backups follow the same database as everything else. The
Projects deadline calendar remains the place for task due dates; the two do not
copy each other's data.

- Expansion on read keeps writes simple but bounds ranges and series; very
  dense calendars must page by narrower windows.
- Subscription links are bearer credentials in URLs: calendar apps, proxies or
  logs may record them. They are read only, scoped to one calendar, revocable,
  and stop working when access ends, but a leaked link exposes that calendar
  until revoked. Operators should keep the feed path out of access logs.
- The per-token rate limit is in process memory; several application processes
  each apply their own limit.
- Attendance responses apply to the whole series. Per-occurrence responses,
  time proposals, free/busy, resources and room booking are not included.
- Removing an attendee removes their response and their read access. Changing
  an event's time keeps existing responses.
- Deleting an event deletes its overrides and attendance. Earlier receipts
  still hold the inputs; retention follows the platform's receipt policy.
- No email invitations, iTIP/iMIP, CalDAV, import or provider sync. Adding any
  of them is a separate decision behind `calendar.provider` or a new port.
