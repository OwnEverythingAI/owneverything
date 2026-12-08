# 0019. First-owner setup in the browser

- **Status:** Accepted
- **Date:** 2026-10-28
- **Supersedes:** ADR 0008 decision 3's operator-only restriction for the first local account. Public registration remains disabled; ADR 0011's team administration rules remain in force.

## Context

A fresh local installation requires two operator commands before anyone can use
the app. The operator should be able to create the first owner in the browser
without making an unclaimed installation available to its first public visitor.

## Decision

1. Configured `local` and `both` installations show first-owner setup at `/login`
   while the workspace has no memberships and no completed setup record. Demo
   and OIDC-only installations retain their existing behavior. Company SSO
   provisioning remains an explicit operator procedure.
2. Setup requires a 256-bit code derived with HMAC-SHA-256 from the authentication
   secret, a fixed setup-purpose string and the configured organization ID. The
   web process prints it once on its first request (including Compose's startup
   healthcheck), only while setup is available. It is stable across restarts and
   replicas, is never returned by an HTTP endpoint, and is compared in constant
   time. Log access is deployment authority. Changing the auth secret changes
   the code, with the existing session/credential consequences of secret rotation.
3. `POST /api/setup` accepts only exact-origin, bounded JSON with the code, name,
   email and password. It validates all fields, enforces company sign-in policy,
   and creates a new user, hashed local credential, owner membership and durable
   completion record in one transaction under the existing workspace membership
   advisory lock. Concurrent submissions cannot create two owners. Existing
   accounts cannot be claimed through this endpoint. Failures leave setup open
   for a corrected submission; successful retries report that setup is closed.
4. Setup is identity provisioning, like sign-in and the operator auth CLI, not a
   business plugin action. Passwords and setup codes do not enter action receipts,
   events or browser storage. It grants only the existing owner role through the
   host's explicit permission map and creates no session. The user signs in
   through the ordinary auth flow after completion.
5. Completion persists independently of memberships. The migration marks existing
   member workspaces complete, and CLI membership grants also close setup. Owner
   removal, role changes, restarts and code changes cannot reopen completed setup.
   Recovery continues through the operator CLI. The database backup includes
   completion state.

## Consequences

The first owner can use the browser after starting Compose and reading its logs.
Deployment still supplies database/auth configuration and its public origin.
Operators protect startup logs until setup completes and include `/api/setup`
in their proxy rate limits. The endpoint does not send email, verify mailbox
ownership, enable public sign-up or provide browser-based password recovery.

The reference app and customer template mount the same host-owned handler and
form. Existing customer hosts can opt into the new endpoint by adding the
`/api/setup` route; no business module changes are required.
