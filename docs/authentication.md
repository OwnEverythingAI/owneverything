# Authentication and workspace access

Authentication is shared by every module. Customers choose sign-in methods;
plugins receive a server-derived principal through the normal action runtime.
Self-hosted and managed deployments run the same build and configuration.

## Start a standalone installation

Use a dedicated PostgreSQL database. Set these variables in your deployment
secret store or an untracked environment file and load them into the process:

```sh
DATABASE_URL=postgres://.../owneverything
OWNEVERYTHING_AUTH_MODE=local
OWNEVERYTHING_PUBLIC_URL=https://workspace.example.com
OWNEVERYTHING_AUTH_SECRET=<at-least-32-random-characters>
OWNEVERYTHING_ORGANIZATION_ID=your-stable-workspace-id
```

Generate the secret with `openssl rand -base64 48`. Do not commit it. The public
URL is an exact origin with no trailing slash. HTTP is allowed only on loopback
for local development. The app does not load an arbitrary `.env` automatically.

The application uses `OWNEVERYTHING_*` environment keys for authentication,
database, and encryption configuration. Keep `DATABASE_URL` pointed at the
installation's database; browser appearance preferences use the
`owneverything.*` storage keys.

Run migrations as one maintenance job before starting the new build:

```sh
pnpm install --frozen-lockfile
pnpm auth migrate
pnpm build
pnpm start
```

For a fresh `local` or `both` workspace, open the configured public URL and
create your first owner in the setup form. The web process prints a workspace
setup code on its first request (Compose's healthcheck does this at startup).
Copy that code from the app logs and enter your name, email and a password of
12–128 characters. Then sign in normally. The code never appears in browser
responses; keep deployment logs private until setup is complete. Setup is
permanently disabled after initialization, including after owner revocation.

For operator provisioning or recovery, the CLI remains available:

```sh
pnpm auth create-user owner@example.com 'Workspace owner' < /secure/password-file
pnpm auth grant <returned-user-id> owner
```

Use a password of 12–128 characters, provide it through stdin, and remove the
temporary protected file afterward. A password-manager command that writes to
stdout can be piped to the CLI instead. Never put passwords in command arguments
or shell history. Creating a user does not grant workspace access automatically.

The first signed-in workspace is empty. In CRM, add a company, optionally a
contact, then a deal. Edits persist and use optimistic versions. The editor
currently creates and edits USD deals only; imported deals in other currencies
remain visible with their minor-unit amount. Searches cover loaded rows; use
Load more for subsequent pages. Plugin attributes are preserved when editing.
Projects and tasks also persist; see [Projects and onboarding](projects-and-onboarding.md) for the deal-won handoff and customer policy overrides.

## Company SSO

Use `OWNEVERYTHING_AUTH_MODE=oidc` to enforce company sign-in, or `both` when local login
is an intentional alternative. Configure:

```sh
OWNEVERYTHING_OIDC_DISCOVERY_URL=https://identity.example.com/.well-known/openid-configuration
OWNEVERYTHING_OIDC_CLIENT_ID=<registered-client-id>
OWNEVERYTHING_OIDC_CLIENT_SECRET=<client-secret>
```

Register a confidential OIDC client with authorization-code flow, PKCE S256,
and `openid profile email` scopes. Set its redirect URI to:

```text
https://workspace.example.com/api/auth/callback/company
```

Discovery must publish an issuer and JWKS endpoint. ID tokens must have a valid
signature, issuer, audience, expiry and nonce. The provider must supply a stable
`sub`, email and name. Configure MFA and conditional access at your IdP. Selecting
`both` deliberately permits password login without IdP MFA.

On first company sign-in, users see their internal ID and an access request
message. Verify the person and grant their role with `pnpm auth grant`. Do not
grant access automatically by email domain. A matching email never silently
links a new provider identity to an existing user.

To migrate an existing local account to SSO, independently verify the user's
immutable subject in your IdP's administration console, then run:

```sh
pnpm auth bind-oidc <existing-internal-user-id> <verified-provider-subject>
```

This preserves the internal user ID, membership and action history, and revokes
existing sessions. Duplicate provider bindings fail. Changing the configured
authority URL changes the identity namespace; plan and verify bindings before
switching providers. The user must sign in again after a mode or authority change.
Do not expose this CLI as a public API or let users provide unverified subjects.

## Access and recovery

```sh
pnpm auth users
pnpm auth grant <user-id> viewer
pnpm auth grant <user-id> editor
pnpm auth revoke <user-id>
pnpm auth reset-password <user-id> < /secure/new-password-file
```

Owner and editor currently have CRM read/write access; viewer has read access.
Owners can also manage invitations, roles, and revocation in the browser; see [Team access](team-access.md). Operator recovery commands still require database access. Role
changes, revocation, identity binding and password resets revoke existing
sessions. A password reset creates the local credential when the member has none
(for example an owner who only ever signed in through a hosting console); recover
company SSO accounts through the IdP. Retain operator command audit logs without passwords.

IdP removal alone does not yet terminate a local session. Revoke workspace
membership explicitly during offboarding. Automated provisioning and IdP lifecycle revocation remain subsequent work.
Invitations and browser administration are available through [Team](team-access.md).

## Hosting console (optional)

A managed installation can let the console that hosts it sign its owner in
without a second password ([ADR 0088](adr/0088-hosting-console-sign-in.md)).
Both settings are unset on a self-hosted installation, which then has no such
endpoint or link.

```dotenv
# Adds "Cloud Billing & Plan" links for workspace owners.
OWNEVERYTHING_CLOUD_CONSOLE_URL=https://console.example.com
# Also accepts the console's short-lived, single-use sign-in tokens.
OWNEVERYTHING_CLOUD_CONSOLE_SSO=1
```

With sign-in enabled, an unclaimed workspace's first owner is created from the
console's verified name and email, with no password. They can add one later
from the account menu, and `/login` offers "Continue with" the console
alongside the password form. Sign-in requires the console URL and is refused
with `OWNEVERYTHING_AUTH_MODE=oidc`. Enabling it means whoever controls the
owner's console account can enter the workspace.

## Customer composition and upgrades

- The customer repository's server composition holds the role-permission map
  and the ordered plugin list (`defineServerHost`, ADR 0013). In the reference
  installation these are `apps/web/src/server/workspace.ts` and
  `apps/web/src/server/platform.ts`.
- `@owneverything/host/server` composes auth, sessions, and the HTTP handlers
  from that server host.
- `packages/core/src/auth` owns identity, membership, policy and persistence.
  Modules use the membership helpers in `@owneverything/core` and the
  `workspace.*` actions instead of importing it (ADR 0014).
- `ActionClient` in `@owneverything/core/web` gives module pages a transport without coupling
  them to the host or authentication provider. The server remains authoritative.

Extend roles explicitly when adding plugin permissions. Plugins cannot grant
themselves permissions by returning a principal from a browser request. They
remain trusted server code with database access, not sandboxed programs.

Back up the database and auth secret together. The secret signs sessions and
encrypts stored OAuth access/refresh tokens; replacing it invalidates cookies
and can make those tokens unreadable. Plan a rotation rather than generating a
new secret on each restart. Apply append-only core and plugin migrations from
the pinned release. Do not edit an applied migration or delete disabled-plugin
data. Test backup restoration before upgrades.

## Deployment boundary

Serve the Node app behind HTTPS. Bind it to a private interface and restrict
direct access. The trusted reverse proxy must **replace**, not append or trust,
incoming `X-Real-IP` with the actual client IP. Better Auth uses only that header
for database-backed login rate limits. Without an IP, requests share a fallback
bucket; this is safe against bypass but can throttle unrelated users. Apply
proxy request size/rate limits to `/api/auth/*` and business endpoints, including
`/api/mcp` (remote agents, [ADR 0039](adr/0039-remote-agent-credentials.md)), as well.
Business action bodies are limited to 64 KiB by the app. Auth cookies are
HttpOnly, SameSite and Secure on HTTPS origins; sessions are checked in Postgres
(`cookieCache: { enabled: false }`), default to a 30-day sliding window (renewed
every 24 hours while used), and can be tuned between 15 minutes and 90 days via
`OWNEVERYTHING_SESSION_TTL_SECONDS` ([ADR 0100](adr/0100-configurable-30-day-sliding-workspace-sessions.md)).

Never cache authenticated HTML, server-function responses or auth/action API
responses at a CDN. Configure a backup/restore policy, auth-table expiry cleanup,
business receipt retention and operator audit collection before customer use.

If none of the `OWNEVERYTHING_AUTH_*`, public URL, organization, or OIDC settings is
present, the app remains a demo and `/api/actions` is disabled. Partial auth
configuration produces an error, not a fallback to an open workspace.

## Verification

Use a disposable database: existing outbox tests delete its outbox contents.

```sh
DATABASE_URL=postgres://owneverything:owneverything@localhost:5432/owneverything_test pnpm check
pnpm build
pnpm test:e2e
DATABASE_URL=postgres://owneverything:owneverything@localhost:5432/owneverything_test pnpm test:e2e:auth
```

Integration tests exercise the real auth handler/database, a signed mock OIDC
issuer, PKCE, wrong-audience rejection, denied email linking, explicit identity
binding, memberships, revocation and customer overrides. Browser tests exercise
sign-in, linked records, persistence, editing, read-only roles, sign-out and mobile
appearance. A real company's IdP still needs its own staging acceptance test.

Library references: [Better Auth OIDC](https://better-auth.com/docs/plugins/generic-oauth),
[Drizzle adapter](https://better-auth.com/docs/adapters/drizzle),
[TanStack integration](https://better-auth.com/docs/integrations/tanstack).
