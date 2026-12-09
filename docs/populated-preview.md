# Populated local workspace

`pnpm preview:seed` creates a persistent, fictional workspace for reviewing the
application with substantial data. Unlike the in-memory demo, this uses local
authentication, Postgres and the installed business actions. Edits persist in
the preview database. It contains no real customer information and calls no
external providers.

The generator enables the catalog apps it seeds (`crm`, `support`, `messaging`,
`calendar`, `ops`, `automations`, and `reports`) via `workspace.app.enable`, then
creates six members, 64 companies, 128 contacts, 80 deals,
60 projects, 734 tasks, five workspace labels, four personal task views,
97 support tickets (with published desk policies: an Operations queue workflow, London business hours, three SLA
targets and round-robin assignment; 48 recorded first responses, six canned replies,
three merged tickets, one unmerged ticket and eight related-ticket links), 72 documents in three spaces plus one decision-record
template, eight channels with 360 messages, and six calendars (the team calendar and five
personal calendars, two of them shared) with 39 events, three of them recurring,
and 36 attendance responses. Fifteen documents link to a company or an earlier brief, so
those records show backlinks, and four documents carry a comment thread that
mentions the owner (one resolved). Tasks carry identifiers, priorities, estimates and labels; the first 12
projects include a subtask and a blocking dependency, and 12 tickets have a
linked follow-up task. Dates span past and
upcoming work; completed projects retain completed tasks. Creation timestamps
are current: this is a year-sized dataset, not a backdated activity history, so
weekly report charts show activity in the current week only.

It also creates two Ops alert sources with six alerts across every severity
(three firing, three resolved; the critical firing alert opened one automatic
Support ticket, counted above), two published automations that do not match
any seeded event, and one captured Memory conversation: a three-message thread
with a published brief. These run through the same trusted intake actions as
the signed alert endpoint and Slack capture, so the alerts are labelled as
fictional and the Slack links point to a placeholder workspace. Nothing is
received from or sent to a monitoring system or Slack.

CRM records include company domains and profiles, contact titles and phones,
deal owners, close dates, contact roles and a few euro values, and 40 deal
notes with logged calls, meetings and next-step reminders.

## Run it

Use Node and pnpm versions supported by the root package, install dependencies,
and build the app. Start a disposable Postgres instance using a unique Compose
project and an unused port as described in `CLAUDE.md`. Create a **new, empty**
database whose name ends in `_preview` on that local server. Do not use the
integration-test database; test cleanup can delete records and outbox entries.

Set these environment variables in the shell used for both commands below:

```sh
export DATABASE_URL=postgres://owneverything:owneverything@127.0.0.1:55493/workspace_preview
export OWNEVERYTHING_AUTH_MODE=local
export OWNEVERYTHING_PUBLIC_URL=http://127.0.0.1:4174
export OWNEVERYTHING_ORGANIZATION_ID=workspace-preview
export OWNEVERYTHING_PREVIEW_PASSWORD='choose-a-local-preview-password'
export OWNEVERYTHING_AUTH_SECRET='choose-a-random-secret-of-at-least-32-characters'
export HOST=127.0.0.1
export PORT=4174
pnpm preview:seed
pnpm start
```

In a second terminal with the same environment, run `pnpm worker run` to process
ordinary business events and enabled-app worker loops (or omit
`OWNEVERYTHING_EMBEDDED_WORKER=0` to let `pnpm start` run the unified embedded
worker). This enables workflows such as creating onboarding work when a deal is
won. The generated deals deliberately exclude the won stage; running the worker
does not create a second set of onboarding projects from the initial fixture.
`pnpm worker status` reports pending/failed events and worker loop readiness.

Choose your own password and random secret. Do not commit them. Sign in at the
configured origin as `owner@preview.example.test` with the preview password.
`member1@preview.example.test` through `member4@preview.example.test` are editors;
`member5@preview.example.test` is a viewer. All use the same preview password.
Keep this fixture on loopback and do not deploy these accounts publicly.

The generator validates loopback origins, the dedicated database suffix,
organization suffix and credentials before writing. It refuses any existing
user tables before applying migrations. It never clears or overwrites a
populated database. If generation fails partway through, inspect the error and
create another empty preview database. Rerunning against the partial database
will refuse it too.

## Review paths

- **Home:** switch between Mine, All open, Reviews and Overdue; search across
  projects; load another page; save filters; select tasks for a reviewed bulk edit.
- **Notifications:** the owner's Home Notifications tab and the Notifications rail badge hold
  fictional mentions and direct messages, two already marked done; try the
  filters, `j`/`k`/`e`, bulk acknowledgement and quiet settings.
- **Projects:** explore the portfolio, open a project or task in a side panel,
  expand it, and use Calendar to inspect daily deadlines and full date counts.
- **CRM:** search companies, contacts and deals, then follow their related records.
- **Support:** filter the inbox, open a ticket with its project and notes, or
  select a bounded group of tickets for reviewed bulk triage.
- **Documents and Messages:** inspect linked briefs, revisions, history searches
  and message threads. Open a company panel to see its **Documents** section,
  read the comment threads, try **New from template** in Team decisions, and
  check the **Notifications** tab on Home for comment mentions and messages as the owner. The private Leadership planning channel belongs to the owner.
- **Calendar:** switch between Month, Week and Agenda with `m`, `w`, `a`, `t`,
  `n` and `p`; open the recurring standup (one occurrence is cancelled), answer
  an invitation, follow an event's linked project, deal, ticket or document, and
  review sharing and subscription links in Calendar settings. Home's Calendar
  view lists today and the next seven days.
- **Ops, Automations and Memory:** filter firing and resolved alerts and open
  the alert with its linked ticket, review the two published rules and their
  publication history, and open the published brief from Memory. Home's
  Firing alerts tab summarises the same recorded alerts.
- **Reports:** switch between 4, 12 and 26 weeks, hover a tile for its
  definition, read a chart with the arrow keys or as a table, compare the USD
  and EUR pipelines and weighted forecasts, open an oldest open task, export a
  report as CSV, and see Reports' headline tiles on Home. Earlier weeks show as
  no data because the records were created today.
- **App Catalog & Agents:** inspect `/catalog` to review enabled starter and
  catalog apps, and visit `/agents` to explore Role Templates and provider
  connections.

When finished, stop the local app and worker and remove only this preview's database or
disposable Compose project. Avoid deleting another checkout's server or data.
