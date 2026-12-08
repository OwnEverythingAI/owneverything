# 0042. Telemetry intake and Ops tickets

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0002, 0003, 0004, 0007, 0010, 0020, 0023, 0026, 0027 and
  0034. Support's ticket schema, intake policies and permissions are unchanged.

## Context

The [operating loop](../v1-operating-loop.md#5-telemetry-intake-and-the-ops-module)
needs an alert from the team's running software to become a Support ticket
linked to the service and release it came from. Monitoring tools already
decide when something is wrong; the workspace needs to receive that decision,
deduplicate repeats, and hand it to people through existing Support work.

Two concerns pull in different directions. Alert records are small, low-volume
business data that should share the installation's transaction boundary with
tickets, receipts and outbox events. Raw telemetry (traces, logs and metrics) is
high-volume and would overwhelm one Postgres database, its backups and its
restore time. Proposal §6.3 allows a module its own store only with an explicit
synchronization, consistency, backup and access design. Observability as a
product is out of scope.

An inbound webhook is also an unauthenticated network edge. The Slack adapter
(ADR 0034) established the pattern: verify exact bytes, bound the body, bind the
sender to one organization in host configuration, and call an ordinary action
with a service principal that no browser role holds.

## Options considered

1. **Alerts only now; raw telemetry later behind a port (chosen).** Small
   Postgres rows for sources, alerts and links; a named port for a future store.
   Delivers the loop without operating a second database tonight.
2. **Ingest OpenTelemetry signals into Postgres.** One store, but unbounded
   volume in the business database and its backups, and a product-sized query
   surface.
3. **Ship a ClickHouse store and collector with the module.** Complete, but it
   needs provisioning, snapshots and an access model that belong to the hosting
   program (ADR 0037), which another change owns.
4. **Vendor-specific webhooks first** (Alertmanager, Grafana, Datadog formats).
   Convenient for one sender, but each has its own authentication story and
   payload drift; a documented generic contract is the stable boundary.

## Decision

1. **An optional `ops` module** (`@owneverything/mod-ops`) owns alert sources,
   alert records and alert-to-ticket links in its own append-only migrations.
   It imports only core and contracts. Removing it from the composition removes
   its page, Home count and actions; other modules are unaffected.
2. **Sources.** A workspace owner registers a named source (`ops.source.create`)
   and can disable it. The source's secret is operator configuration on the
   server, never stored in the database or shown in the browser. Each configured
   source key is bound to exactly one organization by the composition root.
3. **Generic webhook contract, version 1.** `POST /api/ops/alerts/<source>`
   accepts a strict JSON body with `version`, `name`, `fingerprint`,
   `severity` (`info`, `warning`, `error`, `critical`), `status` (`firing`,
   `resolved`), `title`, `text`, `labels`, `url` and `timestamp`. Unknown fields
   are rejected, including any attempt to name a workspace. A new field is a
   new schema version. Vendor mappings and an OpenTelemetry-shaped adapter are
   follow-up driving adapters onto the same action; none ship in this slice.
4. **Driving adapter rules (ADR 0023 rule 5).** The handler authenticates
   `HMAC-SHA256(secret, "v1:<timestamp>:" + exact body bytes)` with a five-minute
   timestamp window, constant-time comparison, and a 256 KiB streamed bound
   before parsing. Unknown sources are indistinguishable from bad signatures.
   Malformed payloads return 400 with field paths and issue codes only, never
   sender values. It calls `ops.alert.ingest` as the `ops.alerts` service with
   `ops:ingest` and `support:write`. The ingest action rejects any other actor,
   and `ops:ingest` is service-only: no browser role may hold it. The response
   is sent only after the action's transaction commits; failures return 503 so
   the sender retries. The retry key is the source plus a hash of the exact
   body, so a re-signed retry of identical bytes is one delivery.
5. **Deduplication.** Alerts are unique per source and fingerprint. A repeat
   updates last-seen, delivery count and the latest fields. A resolution marks
   the alert resolved; a later firing reopens it. A delivery whose `timestamp`
   is older than the stored observation is acknowledged without change. A
   resolution for an unseen fingerprint creates nothing. `service`, `release`
   and `environment` labels are stored as columns so alerts link to the
   originating release.
6. **Ticket policy is source settings plus an overridable decision.** Each
   source stores `autoTicket` and a minimum severity. The built-in
   `ops.policy.ticket` action applies them: a firing alert at or above the
   threshold with no linked ticket opens one. Customer policy overrides that
   action (ADR 0003). We chose plain source settings over an ADR 0015
   configuration revision because the policy is per source, has two fields,
   and is already versioned with the source row; a revision store per source
   would add publication machinery without a reviewer need. If policy grows
   beyond these fields, it moves to ADR 0015 configuration.
7. **Tickets through public actions only.** Automatic tickets call
   `support.ticket.create` in the ingest transaction, so the alert, link,
   ticket, receipt and outbox events commit or roll back together. As in ADR
   0034, the ticket carries a generic subject and an opaque alert reference,
   not copied alert text. People link an alert to an existing ticket
   (validated by `support.ticket.get`) or create a new one (validated by
   Support's company and project checks) with `ops.alert.linkTicket`. A link
   grants no ticket access. Resolution never closes tickets; it updates the
   alert and emits `ops.alert.changed`.
8. **Composition without Support.** Ops composes alone. Enabling automatic
   tickets or linking fails with "Support is not installed". If Support is
   removed after a source enabled automatic tickets, ingest still records the
   alert for a person rather than rejecting deliveries indefinitely.
9. **Events are metadata only.** `ops.alert.changed` carries the alert ID,
   source ID, version, status, severity and change kind. `ops.source.changed`
   carries ID, version and enabled state. Titles, text, labels and URLs never
   enter events or receipts.
10. **Browser surface.** An Ops page lists alerts filtered by stored severity,
    status and source, with keyset paging. An alert record panel (ADR 0026)
    shows stored fields and links to tickets. A Home contribution (ADR 0027)
    shows firing counts. Labels state plainly that there are no dashboards,
    charts or stored telemetry.
11. **Raw telemetry stays out of Postgres.** A future store sits behind the
    experimental `ops.telemetry-store` port in contracts, with a read-only
    `recentSignals` shape (bounded, scoped to one organization). Its first
    adapter is expected to be a single ClickHouse instance fed by an
    OpenTelemetry collector. No adapter or consumer ships now. Before one does,
    that adapter must meet these obligations:
    - **Access:** only server code reads it, through ordinary authorized Ops
      actions; no browser or agent receives store credentials, and every query
      is filtered by organization.
    - **Backup:** independent disk snapshots with a stated retention, and a
      documented restore that tolerates loss of the store without affecting
      Postgres. Telemetry is not part of `pnpm backup` exports.
    - **Synchronization and consistency:** nothing in Postgres depends on the
      store. Alerts, links and tickets stay authoritative in Postgres; the
      store is append-only evidence that may lag or be lost.
    - **Retention:** bounded by age and size, sized for one team's software.
    The collector and store resources belong to the ADR 0037 Pulumi
    `Installation` component in a follow-up, not to this module.

This is additive plugin API **0.4.7**: new contracts, the Ops plugin, its
actions and events, and one experimental port definition.

## Consequences

An alert from the running installation can become a reviewed Support ticket
linked to the release label it carried, using the same receipts, outbox and
permissions as every other mutation. Senders must sign requests with the
documented HMAC; tools that can only send a static bearer token need a small
relay or a future vendor adapter. Delivery is at-least-once from the sender's
retries; there is no reconciliation against the monitoring tool, and an alert
that never arrives is not detected. Source rows take a share lock per delivery,
which serializes deliveries with an owner's disable but not with each other.

We commit to maintaining the version 1 webhook schema, the service-only
`ops:ingest` permission, metadata-only events, and the obligations listed for
the telemetry-store port. Vendor mappings, an OpenTelemetry adapter, alert
silencing and grouping, retention schedules for alert rows, and any dashboard
or query surface over raw telemetry are future work, each needing its own
review.
