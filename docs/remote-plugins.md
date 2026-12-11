# External Apps (`app.json`) and Remote Plugins

In v0.5, external services connect to OwnEverything either via the standard
**External App Manifest (`app.json`)** (1-click install from `/catalog`,
HMAC-SHA256 signed event webhooks, and role-/app-scoped `POST /api/mcp`
callbacks; see [below](#external-applications-appjson-v05)) or as
command-based remote plugins running **outside** the application process.

A remote plugin or external app runs outside the process with no database
connection and no application credentials. Each invocation receives a
short-lived `oe_run_` credential scoped to its declared permissions and
enabled apps, calls the workspace through `POST /api/mcp`, and leaves normal
action receipts.
[ADR 0044](adr/0044-remote-plugins-and-execution-gateway.md) and
[ADR 0061](adr/0061-v05-reset.md) record the design. Build-time plugins
([plugins.md](plugins.md)) are a different contract: they are trusted server
code inside the process.

Use a remote plugin when the code is not trusted with the process: written by
an agent, pasted in by a customer, or supplied by a vendor. Anything it changes
is an existing, authorized action with a receipt.

## How a run works

The Remote Plugins page (`/remote-plugins`) has three views in its sidebar.
**External apps** lists the services installed from an `app.json`
([below](#external-applications-appjson-v05)). **Command runners** lists the
remote plugins registered from a manifest; the page calls a remote plugin a
command runner. **Runs** lists every run, newest first, and can be filtered by
status.

1. A workspace owner registers a **manifest** with **Register a manifest** in
   the Command runners view. It stays disabled. Opening the runner lists
   exactly which actions (with their kind and permission) and which events the
   plugin asks for.
2. The owner enables it. From then on the owner is its **responsible member**:
   runs act as the plugin's own managed identity (`remote-plugin:<id>`), never
   as the owner, and can do at most what both the manifest and the owner's
   current role allow.
3. The owner queues a run of one command with input that is validated against
   the command's input schema.
4. The unified worker's `remote-runs` loop leases the run (when `remote-plugins`
   is enabled and configured). In the same transaction core
   issues a **run credential**: `oe_run_…`, stored only as a hash, expiring
   when the lease does, limited to the declared actions the owner's role still
   grants, plus `remote-plugins.run.complete`.
5. The worker asks the runtime adapter to start the plugin with the invocation
   and the credential, outside any transaction, and polls.
6. The plugin calls `POST /api/mcp` with `Authorization: Bearer oe_run_…`.
   Every call is an ordinary action call: permissions, `authorize` checks,
   expected versions, receipts and events all apply, and the actor is
   `{ kind: "agent", id: "remote-plugin:<id>", runId }`.
7. The plugin reports its result by calling `remote-plugins.run.complete`.
   The result is validated against the command's result schema and size
   limit, the run is completed or failed, and the credential is revoked in the
   same transaction.

If the time limit passes, the process ends without a result, the start is not
confirmed, or the worker's lease expires, the run is **uncertain**: the plugin
may already have changed things. Nothing is retried automatically. An owner
reviews the run's receipts and either closes it as failed or retries it. A
retry keeps the run ID, so retry keys the plugin used are replayed instead of
repeated. Filter the Runs view by **Uncertain** to find the runs that are
waiting for this review.

To change a registered manifest, open the runner and choose **Replace
manifest**. The runner is disabled again until an owner reviews what the new
manifest may call and enables it. A manifest cannot be replaced while one of
its runs is starting or running.

Cancelling a run revokes its credential at once and asks the runtime to stop.
A process that keeps running can no longer reach the workspace. Disabling the
plugin stops every live run credential of that plugin immediately.

## The manifest

```json
{
  "name": "company-digest",
  "version": "1.0.0",
  "protocolVersion": 1,
  "description": "Summarizes recent companies and proposes follow-ups.",
  "capabilities": {
    "actions": ["crm.company.list", "proposals.company.propose"],
    "events": ["crm.company.changed"]
  },
  "commands": [
    {
      "name": "digest",
      "description": "Build a digest of up to `limit` companies.",
      "input": {
        "type": "object",
        "properties": { "limit": { "type": "integer", "minimum": 1, "maximum": 50 } },
        "required": ["limit"],
        "additionalProperties": false
      },
      "result": {
        "type": "object",
        "properties": { "summary": { "type": "string", "maxLength": 2000 } },
        "required": ["summary"]
      }
    }
  ],
  "limits": { "timeoutSeconds": 120, "maxResultBytes": 8192 },
  "runtime": {
    "kind": "image",
    "image": "europe-docker.pkg.dev/example/plugins/company-digest@sha256:<64 hex>"
  }
}
```

| Field | Rules |
| --- | --- |
| `name` | Lowercase letters, digits and dashes, unique per workspace. |
| `version` | Semantic version. Replacing a manifest disables the plugin until it is enabled again. |
| `protocolVersion` | `1`. |
| `capabilities.actions` | Up to 50 public actions. Each must exist in the composition, be a read action or a mutation marked `agentInvocable`, and be guarded by a permission the registering owner holds. `remote-plugins.*` actions are refused. |
| `capabilities.events` | Up to 50 event types published by an installed plugin. They are shown for review; dispatching runs from events is not implemented yet. |
| `commands` | 1–20 commands. `input` and `result` are JSON Schemas (2020-12) describing objects. Schemas are converted with Zod's JSON Schema support; one it cannot represent is refused at registration. |
| `limits.timeoutSeconds` | 1–3600, default 60. |
| `limits.maxResultBytes` | 2–32768 bytes of JSON, default 16384. |
| `runtime` | `{ "kind": "image", "image": "<name>@sha256:<digest>" }` for isolated runtimes, or `{ "kind": "artifact", "sha256": "<hex>" }` for a file the local adapter runs. Tags are refused: a reviewed manifest names exactly one build. |

Run input is limited to 16 KiB of JSON.

## Writing a plugin in any language

A plugin needs HTTPS and JSON. It receives a `RemoteRunInvocation`:

```json
{
  "protocolVersion": 1,
  "runId": "4b0f…",
  "plugin": { "name": "company-digest", "version": "1.0.0" },
  "command": "digest",
  "input": { "limit": 10 },
  "gatewayUrl": "https://workspace.example.com/api/mcp",
  "deadline": "2026-10-31T12:02:30.000Z",
  "credential": "oe_run_…"
}
```

How it arrives depends on the runtime: the local adapter passes the invocation
on stdin. Treat the credential as a secret: never print or log it.

Each gateway call is one stateless JSON-RPC request; no `initialize` handshake
is needed:

```sh
curl -sS "$GATEWAY_URL" \
  -H "Authorization: Bearer $CREDENTIAL" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2025-06-18' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"crm.company.list","arguments":{"limit":10}}}'
```

The reply is JSON or a short `text/event-stream` whose last `data:` line is
the JSON-RPC response. The action result is the JSON text in
`result.content[0].text`; `result.isError: true` means the action refused,
and the text starts with its code (`FORBIDDEN`, `INVALID_INPUT`, `CONFLICT`,
`NOT_FOUND`). HTTP 401 means the credential is no longer valid: the run was
cancelled, completed or timed out. Stop.

Read actions take their input as `arguments`. Agent-invocable mutations take
`{ "retryKey": "…", "input": { … } }`: choose a key per intended change and
reuse it when retrying that change. Keys are scoped to the run, so a retried
run that sends the same keys gets the first results back.

Report the outcome once:

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{
  "name":"remote-plugins.run.complete",
  "arguments":{"retryKey":"complete","input":{
    "protocolVersion":1,"runId":"4b0f…","status":"completed",
    "result":{"summary":"…"},"usage":{"gatewayCalls":3}}}}}
```

For a failure send `"status":"failed"` with
`"error":{"code":"UPSTREAM_UNAVAILABLE","message":"…"}` (an upper-case code and
up to 500 characters; never include secrets or raw upstream errors). A result
that does not match the command's result schema, or is larger than
`maxResultBytes`, fails the run with `INVALID_RESULT` or `RESULT_TOO_LARGE`.
`usage` is informational.

JavaScript plugins can import `callGatewayTool` from
`@owneverything/mod-remote-plugins/gateway-client`, or copy it: it has no
dependencies.

## Runtime adapters

The module resolves the `remote-plugins.runtime` port (ADR 0023) when the
worker starts. Exactly one adapter is installed per composition; the page shows
which, and whether it is isolated.

### Local subprocess adapter (development only, not isolated)

`localSubprocessRuntimePlugin({ artifacts })` from
`@owneverything/mod-remote-plugins/local` runs a plugin file as a child
process: `node <file>` by default, or a `command` and `args` you configure. The
manifest's `runtime` must be `{ "kind": "artifact", "sha256": … }`, and the
file's checksum is recomputed at every start. The child gets only `PATH` in
its environment and the invocation on stdin. If it prints a
`RemoteRunResult` as JSON on stdout (as the whole output or its last line),
the adapter reports it through the gateway with the run credential, exactly
as if the plugin had called `remote-plugins.run.complete`.

**This is not isolation.** The child runs as the worker's operating-system
user on the worker's network. It can read any file that user can, including
configuration that holds the database URL, and can inspect other processes of
that user. Use it to develop plugins and in tests, never for code you do not
trust. In the reference app it is installed only when
`OWNEVERYTHING_REMOTE_PLUGINS_LOCAL_ARTIFACTS` lists plugin files
(comma-separated paths):

```sh
export OWNEVERYTHING_REMOTE_PLUGINS_LOCAL_ARTIFACTS=/path/to/plugin.mjs
export OWNEVERYTHING_PUBLIC_URL=http://127.0.0.1:3000
pnpm worker
shasum -a 256 /path/to/plugin.mjs   # the manifest's runtime.sha256
```

## Running the worker

When `remote-plugins` is enabled in the workspace App Catalog, the unified
worker (`pnpm worker`, or embedded mode inside `app`) supervises queued runs
once `OWNEVERYTHING_ORGANIZATION_ID`, `OWNEVERYTHING_PUBLIC_URL` (the sandbox
calls `<public URL>/api/mcp`), and a configured runtime adapter are present. It
supervises one run at a time, and logs nothing about inputs, results or
credentials. Stop any standalone worker with the app during upgrades and
restores; runs it was supervising become uncertain when their leases expire.

The reference role map grants `remote-plugins:read` and
`remote-plugins:manage` to owners only. `remote-plugins:run` (the worker) and
`remote-plugins:report` (run credentials) are service-only and never belong in
a role.

## Security boundary

What a remote plugin **can** do: call the actions its enabled manifest
declares, with the permissions the responsible owner's role grants, for the
length of one lease, through `/api/mcp`. Each call is authorized, audited on
the web process's stdout, and leaves a receipt if it changes anything.

What it **cannot** do: connect to the database, read the application's
environment or secrets, call an action outside its manifest (`FORBIDDEN`, even
when the permission is held), call any action after its run ends or is
cancelled (HTTP 401), act in another workspace, read Documents, Messaging or
project-scoped data that require managed-agent resource grants (none are
given yet), or create, enable or manage remote plugins.

Residual risks: the run credential is a bearer secret inside the sandbox for
the length of the lease, so an isolated runtime must prevent the plugin from
sending it elsewhere. Changes to the
owner's role apply from the next run; removing the owner from the workspace,
disabling the plugin or cancelling the run applies immediately. A multi-step
plugin can leave partial effects when it fails half way, which is why lost
outcomes are uncertain and need review.

## Tests

```sh
pnpm --filter @owneverything/mod-remote-plugins test   # local adapter and gateway client
DATABASE_URL=postgres://…/owneverything_test pnpm --filter @owneverything/web exec \
  node --import tsx --test src/server/remote-plugins.test.ts
```

The database test runs a fixture plugin through the local adapter against the
real `/api/mcp` handler: it reads CRM companies, proposes a company through an
agent-invocable mutation (a receipt with the run ID), is refused an undeclared
action, and completes. It also covers manifest validation, schema and size
violations, timeouts, reconciliation, cancellation, disabling and workspace
isolation.

## External Applications (`app.json`, v0.5)

In v0.5, external HTTP services can also connect using the **Standard External App Manifest (`app.json`)**:

- **1-click install**: Owners open `/catalog`, click **Install external app**, and import an `app.json` from a URL (`GET /app.json`) or paste/upload JSON. Manifest fetches and health checks validate target URLs with `validateOutboundUrl` strictly outside database transactions.
- **Sealed secrets**: Setup secrets and an HMAC-SHA256 webhook signing secret are sealed with AES-256-GCM (`OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY`, `OWNEVERYTHING_APP_ENCRYPTION_KEY`, `OWNEVERYTHING_AGENT_ENCRYPTION_KEY`, or `OWNEVERYTHING_AUTH_SECRET` HKDF fallback). Auto-generated or rotated webhook secrets are returned once and stripped from `action_receipts`.
- **Signed outbound event webhooks**: Outbox events matching `manifest.subscribes` (supporting glob patterns via `matchesEventPattern`, suppressing self-loops) are queued and delivered outside DB transactions by the unified worker's `remote-plugins:external-app-webhooks` loop with `X-OwnEverything-Event`, `X-OwnEverything-Delivery`, `X-OwnEverything-Timestamp`, and `X-OwnEverything-Signature: sha256=<hex>` over `${timestamp}.${rawBody}`.
- **Scoped `/api/mcp` callback & runtime gating**: Each webhook delivery provisions a short-lived `oe_run_` credential scoped strictly to `manifest.requestedActions`, enabled workspace apps, the responsible owner's role, and the app's `autonomyPolicy`. Disabling the external app or disabling `remote-plugins` in `/catalog` immediately blocks active credentials at `POST /api/mcp`.

See `examples/reference-external-app/` for a minimal standalone Node.js reference service and `apps/web/src/server/external-apps.test.ts` for the full integration test suite.

## Open integration packs (`app.json` v2)

An open integration pack is an `app.json` with `schemaVersion: 2`
([ADR 0070](adr/0070-open-integration-packs.md),
[ADR 0072](adr/0072-open-integration-packs-stage1-refinements.md)). It
declares a connection, outbound HTTP or MCP tools, inbound webhooks on
`POST /api/hooks/<hookToken>`, record links and starter recipes. The curated
packs are bundled in `packages/contracts/src/catalog/packs/`; the schema is
`OpenIntegrationPackV2` in `@owneverything/contracts`. An installed pack keeps
the manifest it was installed with. A workspace is offered a changed bundled
pack only when its `version` changes, so a pack fix raises the version.

### Tools that need approval

A pack marks a high-impact tool `defaultApproval: "always_approve"`, and an
owner can change the setting per tool after installing. A call to such a tool
from an Autonomous Agent, a member's Personal AI Connection or an
[automation](automations.md#external-tools-that-need-approval) waits in the
[Approvals Inbox](approvals.md#external-tools-that-always-need-approval) and
runs after a person approves it. A member who invokes the tool by hand, in the
browser or the CLI, runs it directly.

### Inbound webhook delivery ids

A delivery is accepted once per workspace, app and delivery key. The key is
the `deliveryIdHeader` when the request carries it, otherwise the value at
`deliveryIdPath` in the body, otherwise the SHA-256 of the raw body.

`deliveryIdPath` must name an id of the **delivery**, never of the object the
event is about. A webhook keyed on a booking or document id accepts the first
event for that object and answers every later one, such as its cancellation,
as a duplicate. When the vendor sends no per-delivery id, name a field the
payload does not carry (the curated packs use `_none`). The key is then the
hash of the body: two different events never share it, and the same bytes
delivered again do.

A webhook event's `updateLink` changes the status of an external link that
already exists, matched on external type and external id. It never creates
one. A tool's `link.externalId` and the webhook's `updateLink.externalId` must
therefore resolve to the same value. The two are trimmed and then compared
exactly: nothing is lower-cased, so `Ada@Example.com` and `ada@example.com`
are different keys.

`updateLink.whenStatusIn` lists the statuses a link must currently have for
the update to apply. Use it so a weaker event cannot overwrite a stronger
status, such as a reply after an unsubscribe. Without it the update always
applies. The event is published either way.

A tool's `link` is written on any successful response. It cannot be made
conditional on what the response says, but its `title` and `status` can quote
the response (`{{response.<path>}}`), so a card can report what the vendor
did.

### Instantly

The curated `instantly` pack connects [Instantly](https://instantly.ai) cold
outbound email through its API v2. It was written from Instantly's published
API reference (<https://developer.instantly.ai>) and is tested against
fixtures built from that reference, not against a live account.

| Tool | Request | Approval |
| --- | --- | --- |
| `list_campaigns` | `GET /api/v2/campaigns` | none (read) |
| `get_campaign_analytics` | `GET /api/v2/campaigns/analytics` | none (read) |
| `list_leads` | `POST /api/v2/leads/list` | none (curated `verifiedRead`) |
| `get_lead` | `GET /api/v2/leads/{id}` | none (read) |
| `add_lead_to_campaign` | `POST /api/v2/leads/add` | always |
| `update_lead` | `PATCH /api/v2/leads/{id}` | always |
| `remove_lead` | `DELETE /api/v2/leads/{id}` | always |

To connect it:

1. Create an API v2 key in Instantly (**Settings > Integrations > API Keys**)
   whose scopes cover reading campaigns and reading and changing leads, and
   enter it as **API key**. It is sent as `Authorization: Bearer <key>` to
   `https://api.instantly.ai` only; the base URL cannot be changed.
2. Choose a long random **Webhook secret**. Instantly's published reference
   describes no webhook signature, so the pack checks a shared secret in a
   header instead.
3. Enable the events you want (`reply_received`, `lead_interested`,
   `email_bounced`, `lead_unsubscribed`) and copy the pack's hook URL.
4. Create one Instantly webhook per event with `POST /api/v2/webhooks`:
   `target_hook_url` is the hook URL, `event_type` the event, and `headers` is
   `{ "X-Instantly-Webhook-Secret": "<your secret>" }`. A delivery without
   that header is answered 401.

`add_lead_to_campaign` with a `contactId` puts a card on that CRM contact. The
card is keyed on the lead's **email address**, which is the only lead
identifier a webhook payload carries, so each event sets the status of the
card with the same address. A lead added to Instantly some other way has no
card, and its events are still published as `ext.instantly.<event>` for
automations.

- **The address must match exactly.** It is trimmed but not lower-cased on
  either side. Pass it in lower case; an event for `Ada@Example.com` does not
  find a card made for `ada@example.com`.
- **The card moves up one ladder only:** Submitted, Replied, Interested,
  Bounced, Unsubscribed. A reply sets Replied only from Submitted, so a later
  reply never hides Interested, and nothing replaces Unsubscribed. Every event
  is still published.
- **The card records the request, not the outcome.** Instantly answers
  success when it adds no lead (blocklisted, invalid, skipped or already in
  the campaign). The card is written anyway; its title repeats the counts
  Instantly reported ("1 added, 0 already in campaign"), and the tool result
  carries `leadsUploaded`.
- **`remove_lead`** marks a card Removed on the contact you name, keyed on the
  email Instantly returns for the deleted lead. Name the contact the lead was
  added from: a different contact gets a new Removed card.

The published payload has no event or delivery id, so a delivery is
identified by the hash of its body (see above). The pack declares no health check, because the
health probe sends no credentials and every Instantly endpoint needs the key.

