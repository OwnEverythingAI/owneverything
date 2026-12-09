# Ops alerts

Ops receives signed alert webhooks from your monitoring tools, records each
alert once per fingerprint, and links alerts to Support tickets. A source can
open a ticket automatically for firing alerts at or above a severity. See
[ADR 0042](adr/0042-telemetry-intake-and-ops-tickets.md) for the decision.

Ops is not an observability product. It stores alert records only: no traces,
logs, metrics, dashboards or charts. Raw telemetry is future work behind the
`ops.telemetry-store` port, outside Postgres.

## Configure

1. Choose a source key per sender, such as `production`: 2–40 characters of
   lowercase letters, digits and dashes, starting with a letter.
2. Generate a secret of at least 32 characters per source (for example
   `openssl rand -hex 32`). Keep it out of source control and the database.
3. Set server-side environment for the reference app. Each key is bound to the
   one workspace named by `OWNEVERYTHING_ORGANIZATION_ID`:

   ```sh
   OWNEVERYTHING_ORGANIZATION_ID=your-local-workspace
   OWNEVERYTHING_OPS_ALERT_SOURCES='[{"key":"production","secret":"<64 hex characters>"}]'
   ```

   Missing or invalid configuration returns 503 and is never echoed. A
   customer composition calls `createOpsAlertHandler(runtime, { sources })`
   from `@owneverything/mod-ops/webhook` with its own bindings; each binding has
   a `key`, `organizationId` and `secret`.
4. Stop writes, run the normal migration procedure (`pnpm auth migrate` in a
   configured development installation), and restart.
5. As a workspace owner, open **Ops → Alert sources**, choose **Add
   source** and enter the same key. Choose whether firing alerts open Support
   tickets automatically and the minimum severity. Automatic tickets require
   Support to be installed.
6. Send a test alert (below) and confirm it appears under **Firing** in Ops
   before relying on it.

Owners can disable a source at any time: open it under **Alert sources** and
clear **Accept deliveries**. Deliveries to a disabled source receive 403 and
are not recorded.

## In the workspace

The Ops sidebar has three alert views, **Firing** (the default, with a count
of firing alerts), **Resolved** and **All**, and a setup view, **Alert
sources**. Each alert view lists the most recently seen alerts first and
filters them by severity and source; the view and filters are part of the page
link. Selecting an alert opens its panel with the stored fields, the sender's
text and labels, and its linked Support tickets. A linked ticket shows its
subject and status to members who can read it in Support, and a short
reference otherwise.

The **Firing alerts** tab on Home shows how many recorded alerts are firing,
how many of those have no linked ticket, and the ten most recently seen.

## Webhook contract (version 1)

`POST /api/ops/alerts/<source-key>` with `Content-Type: application/json`.

| Header                      | Value                                                          |
| --------------------------- | -------------------------------------------------------------- |
| `x-owneverything-timestamp` | Unix time in seconds; must be within 300 seconds of the server |
| `x-owneverything-signature` | `v1=` + hex HMAC-SHA256 of `v1:<timestamp>:<exact body bytes>` |

The body is at most 256 KiB and must match exactly; unknown fields are rejected.

| Field         | Type                                               | Notes                                                    |
| ------------- | -------------------------------------------------- | -------------------------------------------------------- |
| `version`     | `1`                                                | Schema version                                           |
| `name`        | string, 1–200                                      | Alert rule or check name                                 |
| `fingerprint` | 1–200 of `A–Z a–z 0–9 . _ : / @ = -`               | Stable identity within the source; repeats deduplicate   |
| `severity`    | `info` \| `warning` \| `error` \| `critical`       | Ascending order for thresholds                           |
| `status`      | `firing` \| `resolved`                             |                                                          |
| `title`       | string, 1–200                                      |                                                          |
| `text`        | string, up to 4000; optional                       | Shown on the alert; never copied into tickets            |
| `labels`      | object of up to 32 string values (≤200); optional  | `service`, `release` and `environment` are recognized    |
| `url`         | http(s) URL or `null`; optional                    | Link back to the sending tool                            |
| `timestamp`   | ISO 8601 date-time with offset                     | When the sender observed this state                      |

```sh
body='{"version":1,"name":"HighErrorRate","fingerprint":"api:error-rate","severity":"critical","status":"firing","title":"API error rate above 5%","labels":{"service":"api","release":"2026.10.31"},"timestamp":"2026-10-31T08:00:00Z"}'
ts=$(date +%s)
sig=$(printf 'v1:%s:%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -sS https://workspace.example.test/api/ops/alerts/production \
  -H 'content-type: application/json' \
  -H "x-owneverything-timestamp: $ts" \
  -H "x-owneverything-signature: v1=$sig" \
  --data-binary "$body"
```

Sign the exact bytes you send. Reformatting the JSON after signing fails
verification.

| Status | Meaning                                                                    |
| ------ | -------------------------------------------------------------------------- |
| 200    | Committed. `applied: false` means a stale or unmatched delivery was ignored |
| 400    | Invalid JSON or payload; `issues` lists field paths and codes, not values  |
| 401    | Unknown source, bad signature or timestamp outside the window              |
| 403    | Source is disabled                                                         |
| 404    | Source key is configured on the server but not registered in Ops           |
| 413    | Body larger than 256 KiB                                                   |
| 415    | Not JSON                                                                   |
| 503    | Not configured, or not recorded; retry                                     |

The response is sent only after the delivery is committed. Retrying identical
bytes, even re-signed with a new timestamp, is recognized as the same delivery.
Vendor-specific formats (Alertmanager, Grafana, Datadog) are not accepted
directly yet; use a small relay that maps to this schema.

## Alert lifecycle and ticket policy

- The first firing delivery for a fingerprint opens an alert. Repeats update
  last-seen, the delivery count and the latest fields.
- `resolved` marks the alert resolved. A later firing delivery reopens it.
- A delivery whose `timestamp` is older than the stored one is acknowledged and
  ignored. A resolution for an unknown fingerprint records nothing.
- With automatic tickets on, a firing alert at or above the source's minimum
  severity that has no linked ticket opens one through `support.ticket.create`
  in the same transaction. If ticket creation fails, the alert is not recorded
  either and the sender receives 503.
- Tickets get a generic subject such as `Alert follow-up 1a2b3c4d (critical)`
  and the alert ID, never the alert's title, text or labels. Support's normal
  template, routing and assignment policies apply.
- Resolution never closes tickets. It updates the alert and emits
  `ops.alert.changed`, which a plugin can subscribe to.
- Editors and owners can link an alert to an existing ticket or create a new
  linked ticket from the alert panel. To link an existing one, select
  **Link an existing ticket**, type part of its subject and choose it.
  Support validates the ticket and any company or project link; a link grants
  no access to the ticket.

Customer policy overrides `ops.policy.ticket`, which receives source settings
and alert metadata and returns `{ createTicket }`. See [plugins](plugins.md).

### Owner notifications

When a `critical` alert opens or fires again after resolving, every current
workspace owner gets a `critical-alert` notification in the
[unified inbox](notifications.md) (ADR 0054). The summary is the alert title;
the sender's text stays in Ops. Repeated deliveries of one firing add nothing.

## Permissions

| Permission      | Default roles         | Grants                                     |
| --------------- | --------------------- | ------------------------------------------ |
| `ops:read`      | owner, editor, viewer | List and read alerts, sources and counts   |
| `ops:write`     | owner, editor         | Link alerts to tickets                     |
| `ops:configure` | owner                 | Add, rename, disable and set source policy |
| `ops:ingest`    | none (service only)   | Held only by the `ops.alerts` service      |

Linking also needs `support:read` (existing ticket) or `support:write` (new
ticket). Never add `ops:ingest` to a browser role; the ingest action also
rejects every actor other than the `ops.alerts` service.

## Operations and limits

- Alerts, sources and links are ordinary Postgres rows included in backups and
  exports. Secrets are not; restore them from your secret store.
- There is no retention schedule for alert rows yet, no silencing or grouping,
  and no reconciliation with the sending tool. An alert that never arrives is
  not detected.
- One installation can configure up to 50 sources. Each delivery holds a share
  lock on its source and a row lock on its alert; this is sized for one team's
  software, not multi-tenant ingestion.
- Ops shows stored alerts only. Each alert view and the Home tab say so: there
  are no dashboards, charts or stored telemetry, and nothing is monitored live.
- Without Support in the composition, Ops records alerts and reports
  "Support is not installed" when automatic tickets or linking are requested.

## Future telemetry store

Raw traces, logs and metrics sit behind the experimental
`ops.telemetry-store` port (`OpsTelemetryStorePort` in contracts). ADR 0042 lists the access,
backup, consistency and retention obligations that an adapter must meet before it
ships.
