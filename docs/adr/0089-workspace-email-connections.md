# 0089. Workspace email connections, one provider webhook and an inline setup card

- **Status:** Accepted
- **Date:** 2026-12-15
- **Extends:** ADR 0002 (module isolation), ADR 0003 (plugins are the
  customization contract), ADR 0023 (capability ports), ADR 0024 (explicit
  provider adapters), ADR 0036 (private mailboxes and send safety), ADR 0080
  (provider-neutral mail port and verified webhooks) and ADR 0086 (email
  lanes). Amends ADR 0080 decision 4 for Outbound and Inbox only: their
  provider key may now live in one workspace connection instead of on each
  mailbox. Adds one port, one core table, six actions, one event, nullable
  columns on three module tables, optional fields on four action inputs and
  one event payload, one optional dispatch option, one webhook route and one
  web extension point. All additive. The existing webhook routes, app
  settings and mailbox rows are unchanged.

## Context

Setting up one mailbox at a mail provider took three screens and the same
secrets twice. An owner registered a core sender and an Outbound mailbox and
pasted the provider key, pasted a webhook signing secret into the app catalog
for bounce and complaint feedback, then enabled Inbox, entered the same
address and the same key again, created a second webhook at the provider for
received mail and pasted a second signing secret. Missing the last step is not
visible: sequences send, replies never arrive, and stop-on-reply never fires.

Each module kept its own copy of the key because ADR 0080 made credentials a
module's own settings and ADR 0002 keeps modules from reaching into each
other. Nothing shared existed to hold the key once, and no page could show
another module's setup without importing it.

## Options considered

1. **Keep per-module secrets and add a wizard that fills each one in.** No new
   storage. The key is still stored three times, rotates in three places and
   the provider still needs two webhooks.
2. **Store the connection in the generic `workspace_connections` vault.** It
   already seals secrets. Its generic update action can rewrite a row's
   secrets, status and metadata independently of the webhook the provider
   holds, and the webhook path needs typed columns it can read in one query.
3. **A core email connection with typed state, linked to by the modules that
   use it, and one verified webhook that fans out.** One more table and one
   more port; one key, one webhook and one place to disconnect.

For the page: a setup component in a shared UI package that names each
module's actions, or a host-owned card that modules contribute to.

## Decision

Option 3, with a host-owned card.

1. **A workspace email connection is a core record.**
   `workspace_email_connections` holds one mail provider account: its
   provider, the API key and the webhook signing secret (each sealed with
   AES-256-GCM and its own associated data, so a ciphertext cannot be moved to
   another row or column), how the webhook was set up, when a correctly signed
   delivery last arrived, and a cached, non-secret list of the inboxes and
   domains the key can see. `workspace.email.connection.*` actions manage it.
   Mutations need `email:manage` and a person who is a workspace owner at that
   moment; agents and Personal AI Connections cannot call them. No action
   output, event, receipt or error carries a key or a signing secret. Events
   carry the connection's ID, provider, status and version.
2. **A connection keeps the key it was made with.** To change the key, an
   owner connects again and moves the mailboxes to the new connection, which
   bumps each mailbox's own credential version. An Inbox reply is already
   tied to that version (ADR 0036). An Outbound delivery records the
   connection and provider inbox its mailbox was linked to when it was
   prepared, and is sent only while the mailbox is still linked the same way;
   otherwise it is refused and prepared again. So nothing approved for one
   connection is sent with another. A disconnected connection is kept without
   ciphertext and is never reused.
3. **One explicit port per provider** (ADR 0024): `email.connection.agentmail`,
   with the shared `EmailConnectionProvider` contract: discover what a key can
   see, ensure the workspace's webhook exists, remove it. Credentials are
   passed per call. An adapter never follows a redirect, bounds every response
   and its own paging, talks only to the operator's configured base URL over
   TLS, and reports an expected failure as a code from a fixed list, never the
   provider's text. Inboxes and domains fail independently, so a key that may
   not list domains still connects. The AgentMail adapter is provided by the
   plugin that already provides `email.outbound`, so a host composes nothing
   new.
4. **Connecting checks the key before storing it.** The provider is asked
   outside any transaction (`prepareOutsideTx`, which now also receives the
   caller's `actor` so the owner check happens before any provider call). A
   refused key stores nothing. The same key pasted again is the same
   connection.
5. **The webhook is registered by the server, for an address the server
   computes.** The address is `/webhooks/email/<provider>/<connectionId>` on
   `OWNEVERYTHING_PUBLIC_URL`, which must be a public HTTPS address; it is
   never taken from a request. Registration is find-or-create. This
   workspace's webhook is the one that carries its stable name
   (`client_id`) or the ID recorded when it was created. A webhook somebody
   else made is never changed, adopted or deleted: one that already delivers
   to the same address, one narrowed to some inboxes, and a list too long to
   search completely are all reported as a conflict, and the owner uses the
   manual path. One request at a time may talk to the provider about a
   connection's webhook: a lease on the row is claimed in a single statement
   before the call and released with the result. A lost answer is recovered by
   the next attempt, which finds the webhook by name. The events requested are
   exactly `message.received`, `message.bounced` and `message.complained`;
   the spam, blocked and unauthenticated variants carry mail the provider did
   not accept as genuine (ADR 0080 decision 9), so an extra subscription found
   on the workspace's own webhook is removed. The provider's answer about the
   one webhook, not its list, decides whether it is usable, and a change is
   taken as made only when the answer shows it. A person can instead create
   the webhook by hand and paste its signing secret; the server never deletes
   a webhook it did not register. Whoever controls the signing secret can sign
   deliveries, so registering the webhook and storing a secret both need a
   member who supplied the account's key (decision 8), not just an owner. A
   webhook counts as usable only when the provider states that it is enabled,
   subscribed to exactly those events, unrestricted and this workspace's own;
   an answer that leaves any of that unsaid is read back or refused. A
   request repeated under a retry key that already has a receipt does not
   reach the provider again.
6. **One webhook, verified once, fans out.** The route is a driving adapter
   in the host composition (ADR 0023 rule 5). It bounds the body and applies a
   read deadline before anything is looked up, answers every connection that
   cannot receive with the same 401, verifies the Standard Webhooks signature
   over the exact bytes with the connection's own secret inside a five-minute
   window, and only then parses. A verified event goes to the existing
   service-only intake action of each app it concerns:
   - `message.bounced` and `message.complained` go to Outbound's feedback
     intake together with the connection and the provider inbox the event
     names. Intake looks only among deliveries that recorded that connection
     and inbox when they were sent, never at how a mailbox is linked now, and
     an event that names no inbox matches nothing. An event on one account's
     webhook therefore never reaches mail another credential sent. A bounce
     notice that arrives as mail is scoped the same way:
     `inbox.message.received` carries the connection and inbox it arrived
     through.
   - `message.received` goes to the Inbox mailbox linked to the connection for
     the inbox the event names. Inbox records it and publishes
     `inbox.message.received`, which Outbound's stop-on-reply already
     subscribes to (ADR 0004). No mailbox linked means the event is
     acknowledged and dropped. Intake is told which connection verified the
     delivery and records it only while the mailbox, under its row lock, is
     still linked to that connection; the per-mailbox route records only into
     a mailbox that is not linked.
   Retry keys derive from the provider's event ID, which is the same on every
   redelivery and across webhooks, so each consumer's own idempotency absorbs
   a repeat. A consumer that could not decide sends the whole delivery back to
   the provider's retry schedule; a consumer that refused does not.
7. **Modules link; they do not copy.** `outbound_mailboxes` and
   `inbox_mailboxes` gain a nullable `email_connection_id`. A linked mailbox
   stores no key or signing secret of its own, resolves the key from the
   connection immediately before each send, and fails closed when the
   connection is disconnected: Outbound pauses the enrollment as it does for
   any unreadable credential, and Inbox blocks the reply. Outbound checks the
   link and the credential version again under the mailbox row lock when it
   claims the send, with the connection row share-locked so a disconnect
   cannot land before the claim commits; Inbox makes the same checks inside
   the transaction that claims its send. A mailbox is linked only to the
   provider inbox of its own address: the inbox the provider listed for that
   address, by that inbox's own ID, or, when the provider listed none, an ID
   that is the address itself. The check runs on every change of connection,
   inbox or address, so mail judged by policy for one address cannot leave
   from another inbox of the account, and a mailbox is never linked under an
   ID the provider's events would not name. A mailbox has one source for its secrets:
   linking erases its own, and supplying both is refused. An Inbox mailbox is
   linked only once the connection has a webhook secret, so a working mailbox
   is not left with nowhere for its mail to arrive. A mailbox whose connection
   is gone shows as not connected and its replies cannot be approved. A
   provider addresses an inbox by its own ID, which need not be the address,
   so a send passes the mailbox's address to sending policy separately
   (`senderAddress`) and policy never judges an opaque ID. Module rows remain
   the only record of what a mailbox is wired for, so nothing can drift from a
   separate list.
8. **A linked Inbox mailbox stays private** (ADR 0036). A connection's key
   can read every inbox of the account, so only a member who supplied that key
   themselves may point an Inbox mailbox at the connection, one provider inbox
   feeds at most one mailbox (a unique index), and a linked mailbox accepts
   mail only for the provider's own inbox ID. Another owner receives that mail
   by being granted access to the mailbox, or by pasting the key, which is
   what holding it means.
9. **The setup card is the host's; the wiring is each module's.**
   `WebModule.emailCapabilities` lets a module offer a use for a connected
   mailbox: a label, a `status` that reads what is true, and an `enable` that
   finds what exists and creates only what is missing, calling only its own
   actions and core's. The host collects them and gives every page one card
   through `ModulePageProps.EmailSetup`: connect, choose a discovered inbox,
   tick the uses, set up. Uses are wired in their declared order and stop at
   the first failure, with reply intake before sending. A use whose app is
   turned off says how to turn it on. The status pills state only what was
   observed: a webhook is "active" after a correctly signed delivery arrived,
   "registered" before that. Customer plugins contribute uses the same way.
10. **The earlier paths keep working.** `/webhooks/email/outbound`,
    `/api/inbox/email/:provider/:mailboxId` and `/api/support/email/agentmail`,
    their app settings and every existing sender and mailbox row are
    unchanged. A mailbox moves to a connection only when an owner sets it up
    in the card.

## Consequences

Setting up a mailbox is one key, one choice and one button, and the page a
person is working on shows the whole state. A provider account has one key at
rest, one webhook and one place to disconnect. A second provider needs an
adapter for one small port, a webhook normalizer and an entry in the provider
list; the table, the actions, the linking rules and the card do not change.

We accept these limits:

- **Support and Broadcasts are not linked yet.** Support keeps its own app
  settings and webhook. A Support use on a shared connection needs its own
  decision: a desk is shared by every Support member, while a connection's
  mail is private to its key holders, and a transactional desk address cannot
  share an organizational domain with a dedicated outreach domain. Broadcasts
  sends through its bulk port and is unaffected.
- **Replying from Inbox on a dedicated outreach root domain is still refused**
  by the sending policy of ADR 0086 and its successors. Mail arrives and
  stop-on-reply works; a reply from that address goes out another way.
- **Changing a key means connecting again** and setting each mailbox up once
  more in the card.
- **Two requests could still each create a webhook** if a provider ignored its
  own listing between them; the lease makes that one request at a time per
  connection, and a duplicate would only deliver events twice, which every
  consumer absorbs. A lease taken by a request that is then refused before
  its handler runs is released by expiry, after a minute. A client that
  reuses one retry key at the same moment for two different connections can
  have one request refused after its webhook was created; that webhook
  carries this workspace's name for its own connection and is adopted by the
  connection's next registration. Closing that fully needs the retry key
  reserved before any provider call, which is the runtime's to add.
- **An Outbound mailbox that keeps its own key is as before:** replacing that
  key does not invalidate steps already approved. Only a change of connection
  or provider inbox does.
- **Outbound can be wired without the webhook.** Sending then works while
  bounces, complaints and replies cannot arrive; the card says so beside the
  use instead of refusing.
- **A message that looks like a bounce notice but matches no delivery of its
  connection is still mail**, and stops a sequence it answers as any reply
  does. It records no bounce and suppresses nobody.
- **A webhook left at the provider after a failed removal** keeps posting to
  an address that now refuses it, until the provider disables it.
- **The provider's base URL for sending is used as the operator configured
  it.** The new account adapter refuses to send a key over anything but TLS
  (or loopback); the existing send adapter is unchanged, because an
  installation may already route sends through a private proxy, and
  tightening it is a separate decision.
- **The inbox list a link is checked against is the last discovery.** An
  inbox created at the provider afterwards is linked after refreshing the
  list in the card, unless its ID is its address.
- `prepareOutsideTx` gains `actor` and the request's retry key in its context.
  Existing hooks ignore them.
- `migrate-org` re-encrypts the new table's two columns; an installation that
  remaps organization IDs must run a release that knows them.
