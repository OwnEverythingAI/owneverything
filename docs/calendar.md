# Calendar

The optional Calendar module (`@owneverything/mod-calendar`,
[ADR 0050](adr/0050-team-calendar.md)) gives a workspace one shared team
calendar and a private personal calendar for each member, with events,
attendance, in-app reminders, links to work records, a read-only `.ics` export
and per-member subscription links for calendar apps. It does not synchronize
with external calendar providers and sends no email.

The Projects deadline calendar is separate: it shows task due dates and is not
copied into Calendar.

## What people can do

| Who | Can |
| --- | --- |
| Any current member (`calendar:read`) | See the team calendar, their own calendar and calendars shared with them; read events they are invited to; answer their own invitations; export a readable calendar. |
| Owners and editors (`calendar:write`) | Create events on the team calendar and on calendars they own or were given `edit` on; edit events they created while they can still read the calendar. |
| A personal calendar's owner | Make it visible to the workspace (view only), or grant named members `view` or `edit`. |
| Workspace owners | Rename the team calendar. They have **no** implicit access to anyone's personal calendar. |
| Members with `calendar:feed` | Create, replace and revoke their own subscription link for a calendar they can read. |

A viewer role never edits, even with an `edit` grant. Removing someone from the
workspace ends their access at once; their grants are kept but confer nothing
unless membership is restored. Agents and services cannot call calendar actions
in this release.

## Events and time zones

Times are wall-clock values in the event's IANA time zone (the browser's zone
by default). The server stores those values, the zone and the UTC instants;
views show events in the viewer's own zone, and all-day events keep their dates
everywhere. A weekly 09:00 meeting stays at 09:00 local time across
daylight-saving changes. A local time skipped by a clock change moves forward
by the gap; an ambiguous one uses its first occurrence.

Recurrence is none, daily, weekly on chosen weekdays (including the first
day's weekday), or monthly on the first day's date (months without that date
are skipped), each with an optional inclusive **until** date. One occurrence
can be cancelled or changed (title, location or times, moved at most 31 days)
without changing the series; **Restore this occurrence** removes the change.
Events and occurrences last at most 31 days. Attendance applies to the whole
series.

Descriptions are Markdown. They render without HTML, and only `http`, `https`
and `mailto` links become links.

Attendees are workspace members, who answer **Going**, **Maybe** or **Not
going**, and CRM contacts, who are listed by reference without a response.
Inviting a member lets them read that event, never the rest of the calendar.

Links to projects, deals, tickets and documents are checked when added through
each module's own read action and your permissions. A reader who cannot open
a linked record sees that a link exists, not its title.

## Views and keyboard

Calendar opens on **Events**, which has Month, Week and Agenda (30 days from
the chosen day) layouts. In Month, a day shows the events that fit and a
**+N more** link to the agenda from that day; a day number opens its week. The
sidebar lists the calendars you can read, each with a checkbox that shows or
hides it. In **Settings** the same list chooses the calendar to set up: its
name and color, export, subscription link and sharing. Dates and times read
the same in every browser language (`Mar 8`, `1:00 PM`), in your own time
zone. Keyboard shortcuts work outside text fields and panels: `t` today, `n`
next, `p` previous, `m` month, `w` week, `a` agenda.
Events open in the shared record panel, which has attendance controls, edit,
occurrence cancellation and delete. Dragging events is not supported; use
**Edit event**. In the event form, **Members attending** is a searchable list
of workspace members, and contacts and linked records are found by typing
part of a name.

Home gains a **Calendar** view with today's events and the next
seven days. There are no notifications outside the browser.

## Reminders in the inbox

Due reminders also arrive in the unified [notification inbox](notifications.md)
as `reminder` notifications from Calendar (ADR 0054). A core scheduled job
(ADR 0053) runs `calendar.reminder.deliver` once a minute in the process that
delivers the outbox (the embedded web worker or `pnpm worker`), so no extra
process is needed. A reminder is due from the occurrence's start minus its
offset until the occurrence ends, so it arrives about a minute after it falls
due at most. An occurrence that ended while no worker ran gets no
notification. All-day events have no reminders.

Recipients are the event's organizer, while they can still read its calendar,
and member attendees who have not declined. Each recipient gets one
notification per occurrence and reminder offset; changing the offset reminds
again. The notification holds the event title and start time, and opening it
goes through the event's normal access check.

## Export and subscription links

**Settings → Export → Download .ics** returns a snapshot of one
calendar from 60 days ago to a year ahead, with recurring events expanded (at
most 2,000 occurrences or 2 MiB).

**Create subscription link** issues a private address of the form
`https://<host>/api/calendar/feeds/oe_cal_….ics` for calendar apps. It is shown
once; only a SHA-256 hash is stored and the token never appears in action
receipts or events. **Replace link** rotates it and **Revoke link** ends it and
erases the hash. The link serves only that calendar, read only, and only while
the member is still a member whose role grants `calendar:read` and
`calendar:feed` and who can still read the calendar. Every failure, including
more than 30 requests per hour per link, returns the same `404`.

Treat a subscription link like a password: anyone holding it can read that
calendar. Keep `/api/calendar/feeds/` out of proxy access logs where possible.
The rate limit is kept per application process.

## Composition

The reference app installs `createCalendarServerPlugin({ rolePermissions })`
from `@owneverything/mod-calendar/server`, the `webModule` from
`@owneverything/mod-calendar/web`, and the route
`apps/web/src/routes/api.calendar.feeds.$token.ts`, which calls
`createCalendarFeedHandler` from `@owneverything/mod-calendar/feed` with the
installation's `OWNEVERYTHING_ORGANIZATION_ID`. Its role map grants
`calendar:read` and `calendar:feed` to every role and `calendar:write` to
owners and editors. Never grant `calendar:serve` to a role: it belongs to the
feed route's service principal. See the
[customer template](../templates/customer/README.md#optional-modules) for the
steps in a customer repository.

Run `pnpm auth migrate` (in a configured installation) after adding the module. Removing it from the
composition keeps its tables.

## Actions

| Action | Kind | Purpose |
| --- | --- | --- |
| `calendar.calendar.list` | read | Readable calendars with effective access. |
| `calendar.calendar.ensure` | write | Create the team calendar and the caller's personal calendar if missing. |
| `calendar.calendar.update` | write | Rename or recolor, with an expected version. |
| `calendar.calendar.sharing` / `.share` | read / write | Owner-only visibility and grants. |
| `calendar.calendar.export` | read | `.ics` of one readable calendar. |
| `calendar.event.create` / `.update` / `.delete` | write | Events, with expected versions on update and delete. |
| `calendar.event.get` | read | One event with attendees, links, overrides and your attendance. |
| `calendar.event.range` | read | Expanded occurrences in a window of at most 62 days. |
| `calendar.occurrence.update` / `.reset` | write | Change, cancel or restore one occurrence. |
| `calendar.attendance.respond` | write | Answer your own invitation (needs only `calendar:read`). |
| `calendar.feed.list` / `.issue` / `.rotate` / `.revoke` | read / write | Your subscription links. |
| `calendar.feed.read` | read | Service-only: the feed route's renderer. |

Events are metadata only: `calendar.event.changed` (`id`, `calendarId`,
`version`, `change`, `recurring`), `calendar.attendance.changed` (`eventId`,
`calendarId`, `memberId`, `response`, `version`), `calendar.calendar.changed`
and `calendar.feed.changed`. Typed automations can react to them.

## Future synchronization

`calendar.provider` in `@owneverything/contracts` is the named, experimental
boundary for provider adapters (busy times first). Nothing implements or
calls it yet. Synchronization, CalDAV, email invitations and imports are not
part of this release.

## Verify

```sh
pnpm --filter @owneverything/mod-calendar test        # time zones, recurrence, iCalendar
DATABASE_URL=<disposable-postgres-url> pnpm --filter @owneverything/web exec \
  node --import tsx --test src/server/calendar.test.ts
pnpm build && DATABASE_URL=<disposable-postgres-url> pnpm test:e2e:auth   # includes calendar.spec.ts
```

The database tests cover privacy and grants, versions and retries, recurrence
with exceptions and until dates, attendance authority, feed token hashing and
receipt exclusion, the feed route's 404s and single-calendar scope, workspace
isolation and link validation.
