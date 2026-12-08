# 0011. Team access and document spaces

- **Status:** Accepted
- **Date:** 2026-10-27
- **Supersedes:** The operator-only browser-administration restriction in ADR 0008, decision 3. Its identity and authentication rules remain in force.

## Context

Internal collaboration needs self-service team administration and private content.
Module-level permissions alone cannot protect an individual private space.
Documents must remain independently installable and recoverable by self-hosters.

## Decision

1. Core supplies a `team` server plugin through the ordinary action contracts.
   Only a live workspace owner with `team:manage` can list invitations and members,
   change roles, or revoke access. Membership versions detect stale changes.
   A workspace transaction lock serializes membership administration and protects
   the last owner. Role changes and removal delete the target user's sessions.
   The operator CLI remains an explicit recovery mechanism with database access.
2. Owners create seven-day, email-bound invitation links. The browser generates
   256 random bits; only a SHA-256 token hash is stored in the invitation row.
   Tokens travel in URL fragments, are removed from the address bar, and are
   retained in session storage during sign-in. No email is sent automatically.
   Acceptance requires possession of the token and the invited email. Existing
   users must sign in; new local users create a credential atomically with
   acceptance. OIDC-only deployments require a current company session.
   Acceptance never changes an existing membership's role. Tokens, passwords,
   password hashes, and file bodies are excluded from action receipt results
   and event payloads. Passwords are hashed using the existing auth library.
3. Documents owns spaces, explicit user grants, documents, and immutable revisions.
   Workspace spaces follow workspace roles. Private spaces require ownership or
   a grant; workspace owners have no implicit access. A workspace viewer cannot
   gain write access through a space grant. Only the space owner changes sharing.
   Every read, search, write, revision, restore and download checks live membership
   and space access. Revoked membership disables retained grants immediately.
4. The action contract gains an optional asynchronous `authorize` hook, run
   before an override and before returning a retry receipt. Installed plugins
   remain trusted code; this prevents normal overrides and receipt replay from
   bypassing a built-in resource permission check. Existing actions are unchanged.
   Authorization must not write state; mutation hooks may take transaction locks.
   An already-authorized in-flight request may finish after a revocation.
5. Pages use plain text (up to 12,000 characters). Files are limited to 5 MiB and
   stored as base64 text in Postgres revision rows. This deliberately trades
   space efficiency for atomic writes and a single backup/restore procedure.
   An authenticated, exact-origin, bounded 7 MiB JSON transport handles file
   actions; normal actions retain the 64 KiB request cap. Downloads use browser
   attachments with an octet-stream type; uploaded HTML is never rendered.
6. Updates use expected versions. Restore appends a new revision and retains
   current folder and business links. Folder names are flat labels within a
   space. Search covers titles and current page text, with server-side pagination.
   Optional company/project/ticket references are validated through core records
   and public actions. Document content never becomes visible through a link.

## Consequences

Self-hosted and managed installs use the same database, permissions and modules.
Database backups include uploaded files and every revision; no separate object
store or synchronization service is required. The larger file transport must be
included in proxy request-size configuration. Revisions and receipts currently
have no automatic retention cleanup.

This release does not add real-time co-editing, rich text, OCR/file-content search,
public links, guest accounts, nested folder permissions, deletion, or messaging.
Private-space ownership should be planned before offboarding: there is no browser
ownership-transfer or administrator impersonation feature. An operator may restore
membership for the original owner, who can grant another member access. A future
storage adapter or ownership-recovery policy needs its own explicit decision.
