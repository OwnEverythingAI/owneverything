# External Connections & Capability Ports

OwnEverything separates **domain capability ports** in `@owneverything/contracts`, **credential storage and locking** in `@owneverything/core`, and **vendor or broker adapters** composed at startup. This keeps self-hosting at two containers (`app` + `postgres`, Apache 2.0) while allowing optional out-of-process credential brokers such as Nango when needed.

## Core Connections Vault (`workspace_connections`)

`@owneverything/core` owns a shared `workspace_connections` table and `workspace.connection.*` actions (`list`, `get`, `create`, `update`, `disconnect`):

- **Scopes & privacy:**
  - `workspace`: Shared workspace credentials managed exclusively by live workspace `owner` members (`connection:manage`).
  - `member`: Personal connections owned by a single member (`ownerUserId`). Owners never gain implicit visibility into another member's private connections.
- **Sealed secrets:** Secrets (`accessToken`, `refreshToken`, `apiKey`, `webhookSecret`, etc.) are sealed at rest with AES-256-GCM using `OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY` (falling back to `OWNEVERYTHING_APP_ENCRYPTION_KEY` or HKDF from `OWNEVERYTHING_AUTH_SECRET`). Ciphertext AAD binds `[organizationId, id, secretVersion]`, so metadata updates preserve encrypted payloads untouched and only `secretKeys` are returned in API views.
- **Lease-locked token refresh (`refreshConnectionToken`):** Concurrent workers coordinate refreshes using a short-lived database lease (`refresh_locked_until` / `refresh_lock_owner`), calling `OAuthBroker.getAccessToken` strictly outside database transactions so rotating refresh tokens are never invalidated by parallel workers or held open across PgBouncer pools.

## OAuth Brokers (`connections.oauth-broker`)

`OAuthBrokerPort` (`"connections.oauth-broker"`) abstracts OAuth authorization, code exchange, token refresh, and revocation behind two built-in patterns:

1. **Direct OAuth (`createDirectOAuthBroker`):** Self-hosted installations supply their own OAuth `clientId` / `clientSecret` pairs and talk directly to provider token endpoints with zero extra services.
2. **Nango Broker (`createNangoOAuthBroker` / `nangoOAuthBrokerPlugin`):** When `OWNEVERYTHING_OAUTH_BROKER_URL` and `OWNEVERYTHING_OAUTH_BROKER_TOKEN` (preferred, or legacy `OWNEVERYTHING_NANGO_URL` and `OWNEVERYTHING_NANGO_SECRET_KEY`, without cross-pairing) are configured on the server, `connections-nango` registers `OAuthBrokerPort` backed by the OAuth broker (for example a Managed Cloud control plane or an opt-in Compose profile). Master OAuth client secrets stay inside the broker while OwnEverything receives scoped access tokens. HTTPS and public network targets are enforced by default: plain `http://` or private-network URLs log a warning and are skipped unless `OWNEVERYTHING_OAUTH_BROKER_ALLOW_INSECURE_HTTP=1` or `OWNEVERYTHING_OAUTH_BROKER_ALLOW_PRIVATE_NETWORK=1` is set.

## Domain-Shaped Capability Ports

New integration contracts in `@owneverything/contracts` follow domain boundaries rather than vendor names ([ADR 0023](adr/0023-capability-ports-and-adapter-plugins.md)):

| Port Key | Contract | Purpose |
| --- | --- | --- |
| `connections.oauth-broker` | `OAuthBroker` | Direct or Nango-brokered OAuth lifecycle |
| `scm.client` | `ScmClient` | Source-control outbound calls (GitHub, GitLab, Gitea; supersedes `github.client` for new adapters) |
| `payments.provider` | `PaymentsProvider` | Customer lookup, invoices, and payment links (Stripe, Braintree, etc.) |
| `inbox.mail` | `InboxProvider` | Mailbox sync and reviewed reply sends |
| `email.outbound` | `EmailOutbound` | One message (plain text with optional HTML) from a shared sending identity; Support replies use it, AgentMail is the first adapter ([ADR 0080](adr/0080-support-email-channel.md)) |
| `calendar.provider` | `CalendarProvider` | External calendar busy-time synchronization |
| `ops.telemetry-store` | `OpsTelemetryStore` | External raw logs/traces/metrics store |
| `notifications.delivery` | `NotificationDeliveryAdapter` | Out-of-app alerts such as Slack approval cards, posted via `OAuthBrokerPort` or a workspace connection's local `botToken` ([approvals](approvals.md#what-posts-the-card)) |
| `email.connection.agentmail` | `EmailConnectionProvider` | What a mail provider key can see, and the one webhook a workspace receives its events on ([ADR 0089](adr/0089-workspace-email-connections.md)); one explicit port per provider |

`email.outbound` takes its credential per call. The key belongs to a workspace, so it is stored as a sealed Support app setting (`workspace.app.configure`) and read with `readAppSecrets` when a reply is sent or a webhook arrives, not injected from the environment at start. See [Support](support.md#email-channel-adr-0080).

## Workspace Email Connections

A workspace owner connects a mail provider account once, and Outbound and Inbox
link their mailboxes to it instead of each storing the key
([ADR 0089](adr/0089-workspace-email-connections.md)). The setup card appears
at the top of **Outbound → Mailboxes** and **Inbox → Connections**:

1. **Connect.** Paste the provider API key. It is checked with the provider,
   sealed in `workspace_email_connections` and never shown again. The server
   then asks the provider which inboxes and domains the key can see.
2. **Choose a mailbox** from the discovered inboxes. A key that may not list
   inboxes still connects; type the address instead.
3. **Tick what the mailbox is used for** and choose **Set up mailbox**:
   - *Receive replies in Inbox* creates an Inbox mailbox linked to the
     connection. A reply to an Outbound sequence stops it when the sequence
     has stop on reply turned on. It is offered once the connection's webhook
     is set up, so mail always has somewhere to arrive.
   - *Outbound 1:1 sequences* registers the `outbound_1to1` sender when there
     is none, links or creates the Outbound mailbox and runs the DNS preflight.
     A root domain is used only after you confirm it is kept for outreach.

   Setting up finds what already exists and creates only what is missing, so
   it is safe to run again. A mailbox registered earlier with its own key is
   moved to the connection and its stored copy is erased.

**The webhook.** When `OWNEVERYTHING_PUBLIC_URL` is a public HTTPS address, the
server registers one webhook at the provider for `message.received`,
`message.bounced` and `message.complained`, pointing at
`/webhooks/email/agentmail/<connectionId>`, and stores its signing secret
sealed. Each delivery is verified with that secret over the exact bytes before
anything is parsed. The card shows **Webhook registered** once the secret is
stored and **Webhook active** only after a correctly signed delivery has
arrived, so send a test email to the mailbox to confirm it.

**Manual webhook setup** (the fold at the bottom of the card) is for a key
that may not manage webhooks, an installation without a public address of its
own, or an owner who prefers to create the webhook: copy the URL, subscribe it
to those three events only, and paste its `whsec_…` signing secret. The server
never changes or deletes a webhook it did not register; when one already
delivers to the same address it reports a conflict and leaves it alone.

**Who can do what.** Connecting and disconnecting need a workspace owner;
agents and Personal AI Connections cannot call them. Two things need more than
being an owner, because both give access to an account's mail: setting up the
webhook (whoever holds the signing secret can sign deliveries) and pointing an
Inbox mailbox at the connection. Only a member who pasted the account's key
themselves can do either, and one provider inbox feeds one mailbox. Another
owner pastes the same key to become a key holder, or is given access to the
mailbox by its owner.

**Changing a key or disconnecting.** A connection keeps the key it was made
with. To change it, connect the new key and set each mailbox up again in the
card. A sequence step that was prepared before its mailbox moved to another
connection is refused rather than sent with the new key; prepare and approve
it again. Disconnecting erases the key and the signing secret, removes the
webhook the server registered, and stops linked mailboxes from sending and
receiving until they are linked to another connection: Outbound pauses the
enrollment and Inbox blocks the reply rather than sending without a
credential.

**Earlier setups keep working.** `POST /webhooks/email/outbound` with the
Outbound app's signing secret, `POST /api/inbox/email/:provider/:mailboxId`
with a mailbox's own secret, and mailboxes that store their own key are
unchanged. Support and Broadcasts keep their own settings.

A plugin offers its own use for a connected mailbox by exporting
`emailCapabilities` on its `WebModule`, and shows the card on its page with
`ModulePageProps.EmailSetup` (see [`apps/web/README.md`](../apps/web/README.md)).
