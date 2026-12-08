# 0008. Company authentication and authenticated web actions

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

Persistent plugin actions need a trustworthy browser identity. Customers must
choose standalone accounts or their own identity provider without forking CRM,
changing record ownership, or using a different managed-hosting implementation.

## Decision

1. **Core identity, configurable sign-in.** Better Auth with its Drizzle adapter
   handles credentials, OIDC, cookies, and database sessions. Pin both packages.
   Core owns auth migrations and workspace membership. The deployment chooses
   `local`, `oidc`, or `both`; users cannot enable a disabled method.
2. **OIDC first.** One configured company authority uses discovery, verified ID
   tokens, nonce binding and PKCE. Bind identities to the authority discovery
   URL and immutable provider subject. Emails are contact information, not a
   linking credential. Automatic and self-service account linking are disabled.
   An operator may explicitly bind an independently verified provider subject
   to an existing internal user ID when migrating providers.
3. **Authentication does not grant access.** A new SSO identity has no membership.
   Local registration is operator-only. An explicit host-owned role map supplies
   permissions for owner, editor and viewer. The initial owner/editor business
   permissions are equal; user administration is an operator CLI, not a role
   permission or browser endpoint. Customer hosts extend the map for plugin
   actions. Do not automatically grant every installed permission to owners.
4. **Live server checks.** Every action resolves the database session and current
   membership; the request cannot supply an actor, organization, or permissions.
   Auth policy changes invalidate prior action access. Membership changes and
   password resets revoke sessions. Cookie session caching is disabled.
5. **One action path.** The same runtime enforces permissions, schemas, customer
   overrides, versions, retry keys, receipts and transactional events for the
   browser and operator CLI. The browser transport has an exact-origin check,
   JSON validation, bounded bodies and sanitized internal errors. It is a
   same-origin session transport, not a service-token or public MCP API.
6. **Shared hosting model.** Managed and self-hosted installations use the same
   configuration, tables and migrations. Start with one company database per
   installation as in ADR 0007. A host without auth configuration exposes only
   labeled demos and no persistence API. Partial configuration fails closed.

## Consequences

The CRM can persist companies, contacts and deals through plugins. The optional
web `ActionClient` contract keeps host transport out of module code and server
dependencies out of the browser. Existing demo modules remain valid.

Company MFA is enforced at the configured IdP. Local accounts do not yet offer
MFA, passkeys, email recovery or invitations. An SSO-only company must select
`oidc`, not `both`. There is no SCIM, SAML, IdP-initiated login, back-channel
logout or agent credential issuance in this slice. Removing a user at an IdP
does not immediately revoke an existing local session; revoke workspace access
through the CLI until lifecycle provisioning is implemented. Sessions expire
after one day and renew while used; policy/membership checks remain authoritative.

Operator role and binding changes need deployment audit logging. These are not
yet recorded in the business action receipt table. In-flight actions authorized
before a revocation may finish. Production operators must configure proxy trust,
TLS, backups, secret handling, retention and recovery; see the auth runbook.
