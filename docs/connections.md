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

`email.outbound` takes its credential per call. The key belongs to a workspace, so it is stored as a sealed Support app setting (`workspace.app.configure`) and read with `readAppSecrets` when a reply is sent or a webhook arrives, not injected from the environment at start. See [Support](support.md#email-channel-adr-0080).
