# 0049. GitHub intake: pull requests, issues, releases and workflow runs as linked records

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0002, 0003, 0004, 0007, 0010, 0020, 0023, 0026, 0030,
  0034 and 0042. Projects' and Support's schemas, permissions and actions are
  unchanged. Independent of ADR 0033: this observes a team's product
  repositories, not the installation's own source workspace.

## Context

The [operating loop](../v1-operating-loop.md) carries work from a captured
conversation to a ticket or task, through a software change, to a release and
the alerts that follow it. The change itself happens on GitHub for most
teams. Today a person copies pull request links into tasks by hand and checks
GitHub to learn whether a fix merged or a release shipped.

The workspace needs to observe what GitHub already knows (a pull request
opened, was reviewed and merged; an issue closed; a release published; a
workflow run failed) and attach it to the task or ticket it concerns. It does
not need GitHub's diffs, review comments or full payloads, and nothing in the
loop yet needs the workspace to write to GitHub.

An inbound webhook is an unauthenticated network edge. The Slack adapter (ADR
0034) and Ops (ADR 0042) set the pattern: verify the exact bytes, bound the
body, bind the sender to one workspace in host configuration, and call an
ordinary action as a service principal that no browser role holds.

## Options considered

1. **Signed webhooks into a small module, references validated through public
   actions (chosen).** GitHub pushes; the module keeps compact rows and links.
   No credentials to GitHub, no polling, no outbound failure modes.
2. **A GitHub App with OAuth and API polling.** Richer data and backfill, but
   it needs an app registration, token storage and refresh, rate-limit
   handling and outbound calls, none of which the loop needs yet.
3. **Store complete payloads and derive views later.** Flexible, but stores
   bodies, diff metadata and personal data the workspace has no use for, and
   grows without bound.
4. **Links stored on tasks and tickets.** Simple reads, but Projects and
   Support would need to know about GitHub, which breaks ADR 0002.

## Decision

1. **An optional `github` module** (`@owneverything/mod-github`) owns
   connected repositories, captured items (pull requests, issues, releases
   and workflow runs), accepted deliveries, links from items to tasks and
   tickets, and each member's own GitHub login, in its own append-only
   migrations. It imports only core and contracts. Removing it from the
   composition removes its page, panels, Home count and actions.
2. **Repositories.** A workspace owner connects `owner/name`
   (`github.repository.connect`), optionally with the GitHub webhook or app
   hook ID, and can disable it or turn automatic linking off. Names match
   case-insensitively. The webhook secret is per deployment, operator
   configuration on the server, never stored in the database or shown in the
   browser. Connecting a repository does not create the webhook on GitHub.
3. **Driving adapter (ADR 0023 rule 5).** `POST /api/github/events` verifies
   `X-Hub-Signature-256` (HMAC-SHA256 over the exact body bytes, constant-time
   comparison) and streams a 1 MiB bound before parsing. The workspace comes
   from host configuration, never from the payload. `ping` returns 200; event
   names other than `pull_request`, `issues`, `release` and `workflow_run`,
   and unsupported actions within them, return 202 and are not recorded.
   Malformed payloads return 400 with field paths and issue codes only. The
   adapter normalizes the payload to a strict contract and calls
   `github.event.ingest` as the `github.events` service with `github:ingest`,
   `project:read` and `support:read`. The action rejects any other actor;
   `github:ingest` is service-only. The response is sent only after the
   action's transaction commits; unexpected failures return 503 so GitHub's
   redelivery can retry. A repository that is not connected, disabled, or
   receives a delivery from a hook other than its configured one is rejected.
4. **Recorded events.** Pull requests: opened, reopened, closed (with merged),
   edited, synchronize, ready for review, review requested and review request
   removed. Issues: opened, reopened, closed, edited (issue events for pull
   requests are ignored). Releases: published. Workflow runs: completed, with
   conclusion. Check suites are not recorded; workflow runs carry the same
   signal for Actions users, and other check providers can follow as a new
   event kind.
5. **What is stored.** Identifiers, title, state, draft and merged flags,
   author login, URL, branch and head SHA, requested reviewer logins, release
   tag and `target_commitish`, workflow name and conclusion, and the action
   timestamp. Issue and pull request bodies are stored truncated to 4,000
   characters, flagged when truncated, and shown as external content that is
   evidence, never instruction. Diffs, review comments, release notes,
   installation data and full payloads are never stored. A release records
   the tag and its `target_commitish`, which is a commit SHA only when the
   release was created from one; resolving a branch to a SHA would need an
   outbound call.
6. **Deduplication.** The retry key is `github:<X-GitHub-Delivery>`, so a
   redelivery of one delivery reuses its receipt; a delivery ID is also unique
   per workspace. Each delivery has an event identity (repository, kind,
   number or ID, action, action timestamp and, for review requests, the
   reviewer), unique per repository, so the same GitHub occurrence under a new
   delivery ID is acknowledged without change. A delivery whose action
   timestamp is older than the stored one is recorded as history but never
   overwrites newer state, and a merged pull request stays merged.
7. **Automatic links.** When a repository's automatic linking is on, ingest
   scans the branch, title and body of pull requests and issues for
   `task:<uuid>`, `ticket:<uuid>` and task identifiers in the ADR 0046 format
   (`KEY-123`, uppercase in titles and bodies, any case in branch names), at
   most ten of each. Every candidate is validated through the owning
   module's public action (`projects.task.get`, `support.ticket.get`,
   `projects.task.resolve`) before a link is written, so a reference to a
   missing or foreign record links nothing. Identifiers resolve only when
   Projects provides `projects.task.resolve` (ADR 0046); without it they are
   ignored. We did not add a `#<number>` fallback, because tasks have no
   numbers before ADR 0046 and the identifier format follows that decision.
8. **Manual links.** Owners and editors link and unlink with
   `github.link.add` and `github.link.remove`, with the item's expected
   version. A target is validated through Projects' or Support's read action
   with the person's own permissions; if that module is not installed the
   action fails with "Projects is not installed" or "Support is not
   installed". A link is a reference and grants no access. An unlinked pair is
   kept as removed so automatic detection never restores what a person
   removed; a person may link it again.
9. **Events are metadata only.** `github.item.changed` carries item and
   repository IDs, kind, version, state and change kind;
   `github.repository.changed` carries ID, version and enabled state.
   `github.pull_request.merged` carries the pull request and repository IDs,
   number, task ID and the task's version, and is written once per merged pull
   request and linked task, whichever happens last, so an automation (ADR
   0043) can map `taskId` and `taskVersion` onto an action that moves the
   task. `projects.task.update` requires the full task fields, which the
   event does not carry, so that action is a small plugin over Projects'
   public actions until Projects offers a status-only update. Event types follow the envelope's lowercase pattern, hence
   `pull_request`. Titles, bodies, branches, logins and URLs never enter
   events or receipts.
10. **Record sections (extends ADR 0026).** The web contract gains optional
    `recordSections`: a module contributes a section, by target module and
    record type, rendered by the host below that record's own view, with the
    same props and its own error boundary. The section loads data through
    its own authorized actions and never reads the target module's state; if
    the target module is absent the section never appears. GitHub uses it to
    show linked pull requests and issues with their state on task and ticket
    panels. One module provides at most one section per target.
11. **Releases and Ops.** By convention, an Ops alert's `release` label (ADR
    0042) equals the GitHub release tag. The release record lists Ops alerts
    whose `release` matches, read through `ops.alert.list` in the browser
    among the 100 most recently seen alerts, and only when Ops is composed
    and the person holds `ops:read`.
12. **Browser surface.** A GitHub page lists recent items filtered by
    repository, kind and state with keyset paging, and the connected
    repositories. An item record panel shows stored fields, linked work with
    link and unlink controls, deliveries and, for releases, matching alerts.
    Home shows open pull requests and, when the member has set their own
    GitHub login, the count requesting their review. Logins map to members
    only through that explicit per-member setting, which is not verified with
    GitHub and grants nothing.
13. **No outbound calls.** This slice never calls GitHub: no comments, status
    checks, pull request creation or API reads. The future outbound boundary
    is the experimental `github.client` port in contracts, with no adapter or
    consumer yet. There is no OAuth; configuration is operator-side, as for
    Slack and Ops.

This is additive plugin API **0.4.12**: new contracts, the GitHub plugin, its
actions, permissions and events, the optional `recordSections` web
contribution, and one experimental port definition.

## Consequences

A pull request that mentions a task appears on that task with its state, and
merging it can move the task through an automation, using the same receipts,
outbox and permissions as every other mutation. Releases and failed workflow
runs become records that alerts and people can point to.

Delivery is at-least-once from GitHub's redeliveries, which are manual or
operator-driven; a delivery GitHub never sends, or one rejected while a
repository was disabled, is not recovered, and there is no backfill of
history from before the webhook existed. Repositories created under one
deployment secret share that secret; a team that needs per-repository secrets
needs a follow-up decision. Self-reported logins can be wrong; they only
change a member's own Home count.

We commit to maintaining the normalized ingest contract, the service-only
`github:ingest` permission, metadata-only events, the once-per-pair merged
event and the `recordSections` contribution. Outbound comments and status
checks, check suites, per-repository secrets, OAuth and app installation
flows, backfill and search over GitHub items are future work, each needing
its own review.
