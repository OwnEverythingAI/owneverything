# Customer Inbox

Inbox connects a Gmail mailbox to customer conversations, Support and Projects.
Connections are private to their creator until explicitly shared. Owners do not
inherit access to other people's mailboxes. A mailbox's members can read its
retained conversations; workspace viewers cannot triage or send.

## Configure Gmail

Enable the Gmail API and create a Google OAuth **Web application** client for the
installation. Register the exact callback:
`https://your-workspace.example/api/inbox/google/callback`. Local development may
use the corresponding loopback URL. Configure the consent screen and test users
or verification requirements in Google before connecting a real account. See
[Google's OAuth guide](https://developers.google.com/identity/protocols/oauth2/web-server).

Set these server environment variables on both the web process and Inbox worker:

```sh
OWNEVERYTHING_INBOX_GOOGLE_CLIENT_ID=<your OAuth client ID>
OWNEVERYTHING_INBOX_GOOGLE_CLIENT_SECRET=<your OAuth client secret>
OWNEVERYTHING_INBOX_ENCRYPTION_KEY=<32 bytes encoded as base64>
OWNEVERYTHING_PUBLIC_URL=https://your-workspace.example
OWNEVERYTHING_ORGANIZATION_ID=<your workspace ID>
DATABASE_URL=<your installation Postgres URL>
```

Generate the encryption key once with `openssl rand -base64 32` and retain it
outside source and database backups. Do not regenerate it at every start. Run
normal migrations before the new web process (`pnpm auth migrate` in a configured
installation). Enable the **Inbox** app in the workspace App Catalog; the
unified worker (embedded in the web process by default, or standalone via
`pnpm worker`) automatically synchronizes mailboxes and delivers approved
replies when `inbox` is enabled and configured.

The Inbox sidebar lists **All mailboxes** and then each mailbox you can read;
**Connections** is under **Manage**. **All mailboxes** asks each mailbox for its
newest conversations and merges them. In **Connections**, add a mailbox, select
**Connect Google** beside its name, and consent to reading and sending mail. The
callback verifies the Google profile and stores only an encrypted refresh token.
Reconnect must use the same mailbox address; create a new mailbox to connect
another account. No mail is sent during setup. A missing client or encryption
key displays an honest unconfigured state, and **Connect Google** stays disabled.

Use **Save mailbox** on a mailbox to rename it, pause it, or explicitly share
all retained conversations with current members. Members who cannot manage
mailboxes see the ones shared with them as a read-only list.
Pausing blocks new sync/sends but retains readable conversations.
Disconnect erases the local credential, cancels queued replies and stops new
operations. Calls already submitted can still finish. Revoke the application in
Google Account settings to withdraw Google's grant too. Reconnecting does not
recover a revoked grant without renewed Google consent.

## Capture and synchronization

The capture date is fixed at 30 days before creation and shown in the footer of
the mailbox's conversation list, beside the time of the last sync.
The worker processes bounded pages, then checks for changes about every minute;
**Sync now** queues work. Status and errors are refreshed with **Refresh**.
A queued sync with no progress usually means the worker is not running.

Initial capture and new history additions exclude Spam, Trash and messages older
than the capture date. Inbox retains copies: later moves into Trash, archive,
read/unread changes and other label changes are not mirrored. Permanent deletions
observed in Gmail history erase source content and list previews; a tombstone
prevents later pages from restoring it. Expired history clears cached source
content before rebuilding from Gmail, so partially rebuilt conversations can
appear during that process. This behavior follows Gmail's [sync contract](https://developers.google.com/workspace/gmail/api/guides/sync).

Messages display plain text only, with a visible marker above the 50,000-character
limit. HTML-only messages, attachments and older messages beyond the most recent
100 in a thread can be opened through **Open in Gmail**. There is no HTML renderer,
attachment download or full mailbox search claim. Search filters stored subjects
and conversation previews; results use updated-time/ID pagination. Concurrent
activity may move rows between pages.

## Triage and connected work

Open a conversation in the record panel to select its company, project, assignee,
status and an existing ticket, then choose **Save details**. Links retain the
destination's permissions and are
never implicit access grants. Only current members with mailbox access can be
assigned. Directory access is optional; unavailable labels remain neutral.

**Prepare support ticket** and **Prepare project task** open explicit title and
summary fields. Review the text for the target audience: it will be available
under Support or Projects permissions. Creation and the Inbox result link commit
atomically through the existing actions; retries cannot duplicate the handoff.
Creating a task requires a linked project. There is one created ticket and task
link per conversation in this release. The existing company and project panels
provide access to their related business records.

## Replies and uncertain outcomes

Write one recipient and a plain-text body, then choose **Save reply for review**.
The saved reply appears under **Replies in progress**, above the editor, and the
conversation's header says that a draft is waiting. Inspect the saved
recipient/body and select **Approve and queue send**. Approval
binds that exact version; sending never uses an unsaved editor value. A queued
reply can be cancelled until the worker claims it. Sent and cancelled replies
move to **Earlier replies**. Edit a cancelled draft through
the action API or prepare a new reply in the interface. The worker rechecks
membership, mailbox grants, the current configured role permissions and connection
version before attempting the provider call.

A successful send records Google's message ID. Timeouts, provider errors and
worker interruptions become **uncertain** and are never retried automatically.
The mailbox owner must check Google Sent/provider evidence, then record a confirmed
sent message ID or confirm that nothing was sent. A confirmed unsent result becomes
cancelled; prepare and review another reply deliberately. Do not assume that an
error or cancellation after submission means the customer received nothing.

## Customer composition and operations

Compose `createInboxServerPlugin({ rolePermissions, encryptionKey, googleClientId,
callbackUrl })`, `gmailInboxPlugin({ clientId, clientSecret })`, and the browser
`webModule`. The role map must be the same trusted map used by browser principals;
omitting it fails worker authority closed. Customer hosts also mount the callback
using `createInboxOAuthCallback` with their authenticated principal and run
`runInboxOnce` from an operator-owned worker. The reference installation shows all
three entry points. No module imports host code or another module.

Grant `inbox:manage` only to owners, `inbox:read/write/send` to the intended human
roles, and never grant `inbox:run` to browser roles. Service action authorizers also
bind the named worker/callback identity. A replacement adapter provides the
experimental `inbox.mail` port and must preserve bounded pages and send uncertainty;
the port is trusted server code, not a sandbox.

Back up the database and retain the encryption key separately. Captured mail,
access grants, replies, OAuth state and cursors are included in the ordinary
backup. Before a restore, stop the Inbox worker. Reconcile restored queued or
uncertain replies against Google before resuming; an old database cannot know
which external sends happened after its snapshot. A lost encryption key requires
reconnection. Keep historical keys until their retained backups are no longer
needed. No automated retention/purge UI or AI drafting is included.

## Verification

Use a uniquely named disposable Postgres as described in `CLAUDE.md`:

```sh
pnpm --filter @owneverything/mod-inbox test
DATABASE_URL=<disposable-postgres-url> pnpm check
pnpm build
DATABASE_URL=<disposable-postgres-url> pnpm --filter @owneverything/web test:e2e:auth inbox.spec.ts
```

Tests cover Google response contracts and cursor expiry, MIME injection/subject
folding, explicit access and revoked receipt replay, reviewed handoffs, immutable
approval, uncertain sends, current role grants, OAuth replay and browser retry/
draft/mobile behavior. Provider HTTP calls use deterministic fixtures. A real
Google account and consent flow must be smoke-tested during deployment; no live
account or external recipient is used by this repository's acceptance tests.
