# Ops alerts

Ops receives signed alert webhooks from your monitoring tools, records each
alert once per fingerprint, and turns alerts into work: a Projects task, a
Support ticket, or both. A source can create a task or open a ticket
automatically for firing alerts at or above a severity. See
[ADR 0042](adr/0042-telemetry-intake-and-ops-tickets.md) and
[ADR 0079](adr/0079-ops-alerts-route-to-projects-and-stored-source-secrets.md)
for the decisions.

Ops is not an observability product. It stores alert records only: no traces,
logs, metrics, dashboards or charts. Raw telemetry is future work behind the
`ops.telemetry-store` port, outside Postgres.

## Connect a monitoring tool

A workspace owner does this in the browser. No server access is needed. Ops
is a catalog app: enable it under **Catalog** first if it is not in the
sidebar.

1. Open **Ops → Alert sources** and choose **Add source**.
2. Give it a name and a source key, such as `production`: 2–40 characters of
   lowercase letters, digits and dashes, starting with a letter. The key is
   the last part of the webhook URL and cannot be changed later.
3. Optionally choose the project that receives this source's tasks, and turn
   on automatic tasks and their minimum severity. Automatic tickets are a
   separate setting and require Support.
4. Choose **Add source**. The dialog shows the webhook URL,
   `https://<your workspace>/api/ops/alerts/<key>`, and the signing secret.
   **The secret is shown once.** Copy both into your monitoring tool or its
   secret store before closing the dialog.
5. Send a test alert. The dialog's signed request example works as is once
   you set `SECRET`. The dialog and the sources table say **Waiting for first
   delivery** until an alert is recorded, then show when the last one arrived.

To replace a secret, open the source and choose **Rotate secret…**. The old
secret stops verifying at once and the new one is shown once; update the
sender straight away. A lost secret cannot be shown again, only rotated.

Owners can disable a source at any time: open it under **Alert sources** and
clear **Accept deliveries**. Deliveries to a disabled source receive 403 and
are not recorded.

Over the API, `ops.source.create` returns `secret` once and
`ops.source.rotateSecret` returns the replacement once. Both are owner-only
and are not available to agents or Personal AI Connections. A request retried
with the same retry key returns the result without the secret.

### How secrets are stored

Each source's secret is sealed with AES-256-GCM in the `ops_sources` table and
bound to its workspace, source and secret version, so a sealed value copied to
another row does not open. The encryption key is the first of
`OWNEVERYTHING_OPS_ENCRYPTION_KEY`, `OWNEVERYTHING_APP_ENCRYPTION_KEY` (each 32
base64-encoded bytes, `openssl rand -base64 32`) and a key derived from
`OWNEVERYTHING_AUTH_SECRET`. The plaintext is never returned by a list or get
action, logged, or written to an event or a receipt. If the key is lost or
changed, rotate each source's secret.

### Secrets in server configuration

Installations that configured secrets in the environment keep working:

```sh
OWNEVERYTHING_ORGANIZATION_ID=your-local-workspace
OWNEVERYTHING_OPS_ALERT_SOURCES='[{"key":"production","secret":"<64 hex characters>"}]'
```

Each key is bound to the one workspace named by
`OWNEVERYTHING_ORGANIZATION_ID`, and its source must also be registered in
Ops. Invalid configuration returns 503 and is never echoed.

**A stored secret takes precedence.** A source verifies against its stored
secret alone when it has one; the environment applies only to a key with no
stored secret. A source registered before stored secrets existed has none
until an owner chooses **Generate secret…** on it. To move such a source,
generate its secret, update the sender, then remove the key from
`OWNEVERYTHING_OPS_ALERT_SOURCES`.

A stored secret that cannot be opened, for example because the encryption key
changed, is not the same as no stored secret. Its source refuses every
delivery with 401 until the key is restored or the secret is rotated, and it
never falls back to the environment secret, which its owner believes is
retired. The server log names the source key, at most once a minute; the
response says nothing more than a bad signature would.

A customer composition calls
`createOpsAlertHandler(runtime, { stored, sources })` from
`@owneverything/mod-ops/webhook`. `stored` comes from
`storedSourceSecrets(db, organizationId)` in `@owneverything/mod-ops/server`;
`sources` is the optional list of host bindings, each with a `key`,
`organizationId` and `secret`. At least one of the two is required.

## In the workspace

The Ops sidebar has three alert views, **Firing** (the default, with a count
of firing alerts), **Resolved** and **All**, and a setup view, **Alert
sources**. Each alert view lists the most recently seen alerts first and
filters them by severity and source; the view and filters are part of the page
link. The lists update when a new delivery is recorded. The **Linked work**
column counts an alert's tasks and tickets, and marks an automatic task or
ticket that could not be created. Selecting an alert opens its panel with the
stored fields, the sender's text and labels, its linked tasks and its linked
Support tickets. A linked task shows its identifier, title and status to
members who can read it in Projects; a linked ticket shows its subject and
status to members who can read it in Support. Otherwise each shows a short
reference.

The **Firing alerts** tab on Home shows how many recorded alerts are firing,
how many of those have neither a linked task nor a linked ticket, and the ten
most recently seen.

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
| `title`       | string, 1–200                                      | Becomes the title of a task created from the alert       |
| `text`        | string, up to 4000; optional                       | Shown on the alert; never copied into tasks or tickets   |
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

Two characters cannot be stored and are not worth losing an alert over: a NUL
(U+0000) in any text is removed, and an unpaired UTF-16 surrogate is replaced
with U+FFFD. Everything else is stored as sent.

| Status | Meaning                                                                    |
| ------ | -------------------------------------------------------------------------- |
| 200    | Committed. `applied: false` means a stale or unmatched delivery was ignored |
| 400    | Invalid JSON or payload; `issues` lists field paths and codes, not values  |
| 401    | Unknown source, no secret for it, a stored secret that cannot be opened, bad signature or timestamp outside the window |
| 403    | Source is disabled                                                         |
| 404    | Source key is configured on the server but not registered in Ops           |
| 413    | Body larger than 256 KiB                                                   |
| 415    | Not JSON                                                                   |
| 503    | Misconfigured, or not recorded; retry                                      |

Until the signature verifies, the answer does not depend on the source key. A
request for a key that exists and one for a key that does not receive the same
401, or the same 413 when the body is over the limit, so the endpoint cannot be
used to discover source keys. 400 and 415 are returned only to a correctly
signed request, and 403 and 404 only after that.

The response is sent only after the delivery is committed. Retrying identical
bytes, even re-signed with a new timestamp, is recognized as the same delivery.
Vendor-specific formats (Alertmanager, Grafana, Datadog) are not accepted
directly yet; use a small relay that maps to this schema.

## Alert lifecycle and work policy

- The first firing delivery for a fingerprint opens an alert. Repeats update
  last-seen, the delivery count and the latest fields.
- `resolved` marks the alert resolved. A later firing delivery reopens it.
- A delivery whose `timestamp` is older than the stored one is acknowledged and
  ignored. A resolution for an unknown fingerprint records nothing.
- With automatic tasks on, a firing alert at or above the source's minimum
  severity that has no linked task gets one through `projects.task.create`, in
  the source's project, in the same transaction. Its priority follows the
  severity: `info` low, `warning` medium, `error` high, `critical` urgent. It
  waits in the project's **Triage** queue for a person to accept, and it lists
  the alert among its linked records.
- An alert gets one automatic task. Repeats and reopening find the linked task
  and create no second one. If a task already references the alert, for
  example one made by hand in Projects, Ops links that task instead of
  creating another.
- A task's title is the alert's title, with control characters and invisible
  format characters removed (zero-width and direction characters, soft
  hyphens, Unicode tag characters) and at most 200 characters. Nothing else is
  copied: the sender's text, labels and link stay on the alert. Treat the
  title as sender-supplied text, not as an instruction.
- With automatic tickets on, a firing alert at or above the source's ticket
  severity that has no linked ticket opens one through `support.ticket.create`
  in the same transaction. Tickets get a generic subject such as
  `Alert follow-up 1a2b3c4d (critical)` and the alert ID, never the alert's
  title, text or labels. Support's normal template, routing and assignment
  policies apply.
- Resolution never closes tasks or tickets. It updates the alert and emits
  `ops.alert.changed`, which a plugin can subscribe to.
- Editors and owners can create a task or link an existing one from the alert
  panel's **Tasks** section, and link or create a ticket from **Support
  tickets**. **Create task** uses the source's project, or asks for one when
  the source names none. Projects and Support validate what they are given; a
  link grants no access to the task or ticket.

### When Projects or Support is unavailable

An alert is never lost because its target is. If Projects or Support is not
installed, is disabled for the workspace, or refuses the request, Ops records
the alert, acknowledges the delivery and skips the task or ticket. A refusal
means the app answered that what was asked for is missing or invalid, for
example because the source's project was deleted. The alert panel says which
was skipped and why, and the **Linked work** column marks it.

To get the skipped work, fix the cause (enable the app, choose a project) and
then either:

- create the task or ticket from the alert panel, which works at once; or
- wait for the alert's next new firing delivery, which tries again.

A resend of byte-identical JSON does not try again. Identical bytes are one
delivery, so Ops replays the outcome it recorded the first time. Monitoring
tools normally change the `timestamp` on each repeat, which makes it a new
delivery.

Any other failure in the target app is a fault, not a refusal: a permission
the intake service lacks, a result Ops cannot read, a database error. The
delivery rolls back, nothing is recorded, and the sender receives 503 so it
retries.

Turning on automatic tickets when Support is not part of the installation
fails with "Support is not installed"; automatic tasks without Projects fail
the same way.

Customer policy overrides `ops.policy.task` and `ops.policy.ticket`. Each
receives source settings and alert metadata and returns `{ createTask }` or
`{ createTicket }`. See [plugins](plugins.md).

### Owner notifications

When a `critical` alert opens or fires again after resolving, every current
workspace owner gets a `critical-alert` notification in the
[unified inbox](notifications.md) (ADR 0054). The summary is the alert title;
the sender's text stays in Ops. Repeated deliveries of one firing add nothing.

## Permissions

| Permission      | Default roles         | Grants                                     |
| --------------- | --------------------- | ------------------------------------------ |
| `ops:read`      | owner, editor, viewer | List and read alerts, sources and counts   |
| `ops:write`     | owner, editor         | Link alerts to tasks and tickets           |
| `ops:configure` | owner                 | Add, rename, disable, set source policy and rotate secrets |
| `ops:ingest`    | none (service only)   | Held only by the `ops.alerts` service      |

Creating or linking a task also needs `project:write`. Linking a ticket also
needs `support:read` (existing ticket) or `support:write` (new ticket). Never
add `ops:ingest` to a browser role; the ingest action also rejects every actor
other than the `ops.alerts` service, which holds `ops:ingest`, `project:read`,
`project:write` and `support:write`.

## Operations and limits

- Alerts, sources and links are ordinary Postgres rows included in backups and
  exports. Stored source secrets are in those rows, sealed: a restore needs the
  same encryption key, or each secret must be rotated. Secrets kept in server
  configuration are not in the database; restore them from your secret store.
- There is no retention schedule for alert rows yet, no silencing or grouping,
  and no reconciliation with the sending tool. An alert that never arrives is
  not detected.
- Server configuration can name up to 50 sources. Each delivery reads its
  source's sealed secret, then holds a share lock on the source and a row lock
  on its alert; this is sized for one team's software, not multi-tenant
  ingestion.
- A reopened alert whose task is already completed does not reopen that task
  or create another.
- Ops shows stored alerts only. Each alert view and the Home tab say so: there
  are no dashboards, charts or stored telemetry, and nothing is monitored live.
- Without Support in the composition, Ops records alerts and reports
  "Support is not installed" when automatic tickets or ticket linking are
  requested. Without Projects it reports "Projects is not installed" for
  tasks.

## Future telemetry store

Raw traces, logs and metrics sit behind the experimental
`ops.telemetry-store` port (`OpsTelemetryStorePort` in contracts). ADR 0042 lists the access,
backup, consistency and retention obligations that an adapter must meet before it
ships.
