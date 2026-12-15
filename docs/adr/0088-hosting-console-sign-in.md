# 0088. Hosting-console sign-in and billing link

- **Status:** Accepted
- **Date:** 2026-12-15
- **Extends:** ADR 0008 (Authentication and workspace access), ADR 0019 (First-owner setup in the browser). ADR 0019 decision 4 ("creates no session") is unchanged for `/api/setup`; this ADR adds a separate, opt-in path.

## Context

A managed installation is started by a hosting console that the owner has
already signed in to. Today that owner must then create a second account on the
workspace itself: open the workspace, type a name and email again, and choose a
second password. The console already holds the installation's auth secret (it
provisioned it), so it can vouch for its own signed-in owner. Once inside, the
owner also has no way back to the console page where the plan is managed.

A self-hosted installation has no console, and must behave exactly as before.

## Decision

1. **Two optional environment variables, both off by default.**
   - `OWNEVERYTHING_CLOUD_CONSOLE_URL` names the console's HTTPS origin. On its
     own it only adds links: workspace owners see "Cloud Billing & Plan" in the
     account menu and on the Team page, leading to `<console>/billing`.
   - `OWNEVERYTHING_CLOUD_CONSOLE_SSO=1` additionally accepts the console's
     signed sign-in tokens. It requires the URL; without one, configuration
     fails closed like any other partial auth configuration. It is refused with
     `OWNEVERYTHING_AUTH_MODE=oidc`, where only the company IdP may vouch for a
     member.

   With neither set, no endpoint, link or status field exists.
2. **Token.** `base64url(JSON claims) "." base64url(HMAC-SHA-256)`. The key is
   `HMAC-SHA-256(auth secret, ["owneverything:console-sign-in:v1", organization ID])`,
   domain-separated from the setup code and from session cookies. Claims are
   `v`, `aud` (the workspace origin), `sub` (the console's stable user ID),
   `email`, `name`, `jti`, `iat` and `exp`; unknown claims are rejected. A token
   must match this installation's origin, be unexpired, and live no longer
   than five minutes from `iat` to `exp`. Each `jti` is accepted once; used IDs
   are kept in `auth_verification` until they could no longer verify.
3. **Exchange.** `POST /api/auth/console/sign-in` is a Better Auth plugin
   endpoint, registered only when sign-in is enabled. Like `/api/setup` it
   accepts only requests whose `Origin` is exactly the workspace's own, and it
   is rate limited to ten attempts a minute per address. Under the team advisory lock, in one transaction, it:
   - signs in the member linked to `sub`. The link is an `auth_account` row
     with `provider_id = "console"` and an `account_id` of
     `[console origin, sub]`, namespaced as company OIDC subjects are, so
     pointing an installation at a different console never lets a reused
     subject there inherit a member linked under the old one;
   - otherwise, on an unclaimed workspace, creates the first owner from the
     token's name and verified email, with no password, and closes setup;
   - otherwise links `sub` to an existing member with the same email, at the
     role they already hold;
   - otherwise refuses. It never creates a member on a claimed workspace and
     never changes a role.

   The response sets an ordinary session cookie. The token is posted in a
   request body from the workspace's own origin, never placed in a URL the
   server sees.
4. **A password stays possible, never required.** A member with no local
   credential may add one with `POST /api/auth/console/set-password`
   (account menu, "Set workspace password"). It requires a current member on a
   session issued under the current sign-in policy. `pnpm auth reset-password` now
   creates the local credential when the member has none, so an operator can
   recover a console-only owner after moving to self-hosting.
5. **Sign-in page.** When sign-in is enabled, `/login` offers
   "Continue with `<console host>`", which sends the visitor to
   `<console>/open?workspace=<host>`; the console signs them in there and hands
   them back with a fresh token. The password form remains.

## Consequences

Enabling sign-in makes the console an identity provider for the workspace
owner: whoever controls the owner's console account can enter the workspace.
The console already holds the database credentials and auth secret of an
installation it hosts, so this adds no new trust in the console itself, but it
does make the owner's console sign-in (and its second factor) the workspace's
front door. Operators who do not want that leave the flag unset.

The console must only sign tokens for an address it has verified: the
workspace treats `email` as proven, and links an existing member by it. A
sign-in link forwarded to someone else signs them in as its sender for the two
minutes it lives; consoles should mint it only at the moment of navigating.

Changing `OWNEVERYTHING_CLOUD_CONSOLE_URL` does not revoke existing sessions.
Members linked under the old console are found again only by a matching
email, at which point they are linked under the new one.

A self-hosted export carries no console variables and a new auth secret, so
tokens signed for the hosted installation stop verifying. An owner who never
set a password sets one before leaving, or the operator runs
`pnpm auth reset-password` afterwards.

The console's side of the contract (minting tokens and serving the page that
posts them) lives outside this repository. A fixed token in
`packages/core/src/auth/console-sign-in.test.ts` pins the wire format for both.
