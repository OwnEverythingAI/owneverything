# 0036. Customer Inbox and reviewed external email

- **Status:** Accepted
- **Date:** 2026-10-30
- **Extends:** ADRs 0002, 0004, 0007, 0023 and 0034.

## Context

Support and Projects already accept linked customer work, but external email has
no durable intake or reviewed reply path. A mailbox is a private resource: being
a workspace owner must not reveal another person's mail. External sending cannot
be made atomic with a database transaction, and an interrupted send must not
silently send twice.

## Decision

1. Inbox owns mailbox connections, explicit member grants, captured conversations,
   provider message identities, deletion tombstones, reply drafts and OAuth state.
   A workspace owner creates a mailbox and becomes its owner. Other workspace
   owners have no implicit access. Current workspace membership and explicit
   mailbox access are checked on every read and mutation, including receipt replay.
   Viewers can read shared mail but cannot triage or send. Agents have no access.
2. The experimental `inbox.mail` port provides bounded synchronization pages and
   sends. The first adapter is Gmail. Google OAuth uses an authenticated callback,
   one-use creator-bound state, PKCE, explicit readonly/send scopes, profile email
   verification and a reconnect rule that requires the same mailbox address.
   Refresh tokens use AES-256-GCM with organization/mailbox/version associated
   data. Tokens and PKCE verifiers never enter action outputs or receipts.
3. A separate worker serializes network operations per mailbox using durable
   leases. Calls occur outside action transactions. The current installation role
   map is explicitly injected into Inbox; the worker checks the current owner's
   read/manage grants and the approving member's read/send grants, membership and
   mailbox access immediately before provider execution. Omitting the map disables
   worker authority. Revocation cannot recall an already submitted network call.
4. Initial capture begins 30 days before mailbox creation and pages forward over
   recent mail, excluding messages currently in Spam/Trash. History checkpoints
   advance only after a whole page commits; a multi-page initial sync retains its
   initial baseline until complete. History additions use the same date and label
   filter. The product retains captured copies: later archive/trash/label moves
   do not mirror back into Inbox. Observed permanent deletions erase captured
   source text/headers and derived list previews; tombstones prevent resurrection.
   Expired history invalidates captured content before a full resync. Plain text
   is bounded and explicitly marked when truncated; HTML and attachments remain
   in Gmail. This is not a complete mailbox archive or compliance retention tool.
5. Humans save exact reply recipient and body, then approve that saved version.
   Approved replies are immutable and tied to the mailbox credential version.
   Cancellation is allowed before a worker claims the send. Provider errors,
   expired leases and lost responses leave uncertain sends for owner reconciliation;
   they are never automatically retried. Reconciliation requires checking provider
   evidence. A stable Message-ID aids inspection but is not a deduplication claim.
6. Company/project/ticket links are manual and validated through existing public
   actions. A reviewed handoff creates a ticket or task atomically with its link
   using the human principal. The review explicitly states that the selected text
   follows the destination module's audience. Inbox never reads another module's
   tables or grants access to linked records.

## Consequences

The same implementation supports managed and self-hosted installations, with a
separate deploy-time encryption key and Google OAuth client. One provider is
implemented; no general connector framework, agent drafting, arbitrary recipients
from model output, attachment store, outbound campaigns, or mailbox mutation API
is introduced. Database backup includes captured mail, drafts, grants and encrypted
credentials. Operators retain the encryption key separately and stop workers
before restore; restored queued/uncertain sends require reconciliation against the
provider before workers resume. Provider verification and real-account smoke tests
remain deployment setup; deterministic HTTP, database and browser tests make no
external mail calls.
