# 0080. Support's email channel on a provider-neutral mail port

- **Status:** Accepted
- **Date:** 2026-12-10
- **Extends:** ADR 0023 (capability ports), ADR 0036 (send safety), ADR 0041
  (the same rules applied to chat), ADR 0053 (desk policies), ADR 0054
  (notifications), ADR 0062 (Personal AI Connections), ADR 0063 (which named
  the `email.outbound` port), ADR 0076 (tools presented for a model) and
  ADR 0077 (hybrid progressive MCP tools).
  Supersedes, for Support tickets only, the statements in the Support
  documentation that Support never sends email and that reply delivery belongs
  to Inbox. Inbox keeps its Gmail flow unchanged. Adds one port, three
  permissions, eleven actions, two events, three optional ticket fields and an
  optional `approvalSummary` on action definitions (all additive).

## Context

Support was an internal desk. A ticket held a subject, a description and
internal notes; a member answered the customer somewhere else and pressed
**Record first response** so the SLA clock knew. Mail reached Support only as
a ticket a member prepared by hand from an Inbox conversation, and a
customer's reply never reached the ticket at all.

That is half a helpdesk. The other half needs three things the repository did
not have:

- **A way to send.** Nothing sent email. ADR 0063 named a core `email.outbound`
  port, but it was never built. Inbox's `inbox.mail` port is shaped around one
  member's Gmail refresh token and polling, and a mailbox there is private to
  its owner. A shared support address is the opposite: one inbox, every
  Support member.
- **A way to receive** that lands on the right ticket without a person
  matching mail to tickets.
- **Somewhere to keep the credential.** ADR 0023 left per-workspace
  credentials out of scope "until a real integration needs it". Every
  integration so far reads environment variables at start, which means an
  operator, a deploy and a restart before a workspace owner can turn anything
  on.

A sent email cannot be recalled, cannot share a database transaction, and the
first provider offers no idempotency key on send. ADR 0036 already decided how
such a send must behave. An agent drafting replies is the obvious use, and an
agent must not be able to email a customer unreviewed.

## Options considered

1. **Extend Inbox and its `inbox.mail` port.** One place for all mail. But the
   port's contract is a refresh token, a mailbox owner and sync pages, its
   access model is private mailboxes, and Support could reach it only through
   Inbox's actions as a member who happens to have that mailbox.
2. **Support imports a mail provider's SDK.** Shortest path. It ties the
   module to a vendor, adds a dependency, and a customer who uses another
   provider must fork.
3. **A provider-neutral port, Support's own conversation storage, a leased
   worker and a verified webhook.** More parts, each with a precedent here:
   the port (ADR 0023), the reply lifecycle (ADR 0036, ADR 0041) and the
   webhook as a driving adapter (ADR 0042, ADR 0049).

For configuration: environment variables as before, or the workspace's own
app settings, which the app catalog already stores sealed but nothing yet read
back.

## Decision

Option 3, configured from app settings.

1. **The port is `email.outbound`.** It is the port ADR 0063 named, defined in
   `@owneverything/contracts` and `experimental` until a second adapter
   exists. The key has no plugin prefix because the capability is the
   installation's, as ADR 0063 intended; Support is its first consumer and
   core's transactional mail can become the second. It has one operation:
   send one message (the provider-side sending identity, one recipient,
   subject, plain-text `text`, optional `html` for transactional mail,
   `In-Reply-To`, `References`, the provider's own ID of the message answered,
   and the consumer's stable ID for the send). It resolves `sent` with the
   provider's message ID, the `Message-ID` header and the provider thread when
   known, or `rejected` only when the provider refused the request outright.
   Anything else throws. Workspace credentials are passed on each call as a
   key-value map (`credentials: Readonly<Record<string, string>>`, such as
   `{ apiKey }`); an adapter never reads the environment, a file or the
   database. There is no attachment, CC or bulk capability.
2. **Inbound mail is a neutral message, not a port operation.** A provider's
   webhook is a driving adapter (ADR 0023 rule 5): it verifies the request,
   normalizes the payload into `InboundEmail` and calls one ordinary action as
   a service. `InboundEmail` carries opaque provider IDs, the sender, the
   threading headers and bounded plain text.
3. **AgentMail is the first adapter.** `@owneverything/mod-support/agentmail`
   provides the port with plain `fetch` and no SDK. It answers a message
   AgentMail holds through the reply endpoint, which threads it, and starts a
   conversation through the send endpoint. It never follows a redirect, bounds
   and validates the response, and reports failures as codes from a fixed
   list. Its webhook handler accepts `message.received` only; spam, blocked
   and unauthenticated mail arrive as other event types and open nothing.
4. **Credentials are the workspace's app settings.** The inbox, the API key
   and the webhook signing secret are fields of the Support app
   (`workspace.app.configure`), which only a workspace owner can write and
   only from the browser (ADR 0062). Secrets are sealed with the app
   encryption key. The worker and the webhook read them with core's
   `readAppSecrets` at the moment they are needed, so a workspace owner turns
   the channel on by pasting three values and copying one URL, with no
   environment variable and no restart. This amends ADR 0023 rule 3 for this
   port: the adapter is always composed and a credential arrives per call,
   because it belongs to a workspace and not to the installation. A secret
   never appears in an action's input, output, receipt or event.
5. **Support owns the conversation.** `support_messages` holds each inbound
   message and each reply with its text, status, version, author, the member
   the send is attributed to, and the provider, `Message-ID`, `In-Reply-To`,
   `References` and provider thread IDs. A ticket gains an optional requester
   email, a soft reference to the contact it matched, and a channel
   (`internal` or `email`). Internal notes are unchanged and are never sent.
6. **Sending keeps ADR 0036.**
   - `support.reply.save` stores a draft and `support.reply.send` names its
     exact version. Saving fixes everything the reply will say on the wire:
     the recipient, the text, the subject and the message it answers
     (`In-Reply-To`, `References` and the provider's ID). The version
     therefore covers all of it, and mail that arrives after the draft was
     saved cannot change what a member sends or approves. The send action
     only queues: it adds the sending inbox and the member the send is
     attributed to. No handler calls a provider.
   - A worker loop (`runSupportEmailOnce`, run by the processes that run every
     other worker loop) claims one queued reply with a 60-second durable
     lease. Immediately before the provider call it rechecks, in one action,
     the lease with at least 30 seconds left, the reply version, that the
     ticket is not merged, that the configured inbox is still the one the
     reply was approved for, and that the attributed member is still an owner
     or editor whose role grants `support:read` and `support:send` in the
     installation's role map. The role map is injected by the composition
     root; without it nothing is sent. The call happens outside any
     transaction and its result is committed afterwards.
   - A failed check cancels the reply with its reason. A refusal by the
     provider cancels it too: nothing was sent, and a person can correct and
     send again. A timeout, a lost or unreadable response, a server error or
     an expired lease leaves the reply `uncertain`. An uncertain reply is
     never retried. A member holding `support:manage` checks the provider and
     records "sent" with the provider's message ID, or "not sent".
   - A queued reply can be cancelled until a worker claims it, by a member
     who holds `support:send`: taking back a decision to send needs the
     authority to have made it. A claimed send cannot be recalled. An agent
     edits, cancels and asks to send only the replies it drafted itself, never
     cancels a queued one, and loses a draft once a member has edited it.
   - The first-response target is met when the provider accepts the reply (or
     a person reconciles it as sent), through `support.ticket.recordReply`.
7. **Approvals come from the risk tier.** `support.reply.send` is an
   `external_effect` that agents may request, so a managed agent's send waits
   in the Approvals Inbox under the default autonomy policy and runs only when
   a member who holds `support:send` approves it. The approval names the
   reply version, so a draft edited after the request cannot be approved by
   mistake. The reviewer sees what that version is: actions may now declare
   an `approvalSummary`, which `workspace.approval.get` reads when a pending
   request is opened, as the reviewer, and only for a reviewer who holds the
   action's own permission. For a reply it gives the ticket and a way to open
   it, the recipient, the sending inbox, the subject and the first 1,500
   characters of the text, all as plain text, and a warning for anything
   that would make approving fail: a draft changed since the request, a
   merged ticket, a channel that is no longer set up, or a draft saved for
   another mail provider. The same conditions refuse the request before it
   is held. A threaded reply goes through the provider's reply endpoint,
   which takes no subject, so the summary shows the message being answered
   and says the provider sets the subject. The approval list and Slack cards
   never carry the summary. A request whose action describes itself is
   approved one at a time: batch approval refuses it and the inbox offers it
   no checkbox. When the summary cannot be built, the view says so and the
   reviewer must acknowledge having checked another way before approving. A
   member's Personal AI Connection that holds the action's permission reads
   the summary through `workspace.approval.get`; that is intended, because
   it acts as the member and can already read the same reply through
   `support.message.list`. The reply records the approver as the member it is attributed
   to, and the worker rechecks that member. A member with `support:send`,
   including through a Personal AI Connection, sends directly. Saving and
   cancelling a draft are internal writes. Reconciling is an `admin` action
   that agents and Personal AI Connections cannot call.
8. **Inbound mail is verified, bounded and recorded once.** The webhook
   bounds the body, verifies the Standard Webhooks signature that Svix
   delivers with over the exact bytes, using the workspace's own secret and a
   five-minute window, and only then parses anything. Core gains
   `verifyStandardWebhook` for this. Mail for another inbox, and mail from the
   desk's own address, is acknowledged and dropped by the webhook before the
   intake action runs, so no retry receipt remembers the decision: the same
   delivery is accepted once a mistyped inbox setting is corrected. Identical
   bytes are one delivery through the action's retry key; the same provider
   message in different bytes is absorbed by a unique index on the provider
   message ID. Each webhook adapter validates its own signing-secret format
   (for example AgentMail checks the `whsec_` prefix before verifying), and the
   setup panel shows when the last verified message arrived, because settings
   alone do not prove the webhook works.
9. **Thread matching.** An inbound message joins the newest ticket message
   whose `Message-ID` it names in `In-Reply-To` or `References`; failing that,
   the newest message with the same provider and provider thread. A match
   adds the message, follows a merge to the ticket that was kept, applies the
   recorded customer-reply rule (the queue workflow's reopen status and the
   SLA resume) and tells the assignee. No match creates a ticket through
   `support.ticket.create` with the sender as requester and the channel
   `email`, so intake policies still run, and links the company and contact
   when exactly one core contact has that address.
   **What a sender can do.** Mail headers and the sender address are the
   sender's own claim. Someone who knows a `Message-ID` from a conversation,
   or shares its provider thread, can add a message to that ticket: it
   reopens a pending or resolved ticket, resumes its SLA clocks and notifies
   the assignee. They cannot do more. A matched message from an address
   other than the ticket's requester is stored and shown as not from the
   requester, the notification says so, and it never changes the requester,
   the default recipient of the next reply or the message that reply
   answers. A new ticket's company and contact link relies on the sender
   address alone. The provider keeps mail it could not authenticate out of
   `message.received` by default, which is why the webhook must subscribe to
   that event only; an address can still be spoofed in ways provider
   authentication does not catch, so a link is a hint, not proof of identity.
   A closed ticket keeps a late reply but is not reopened, as ADR 0053's
   reply rule covers pending and resolved tickets only.
10. **For a model.** `support.message.list` returns the newest page of a
    conversation, oldest first, with a total and an offset for older
    messages. Over MCP it defaults to ten messages and a concise row that
    keeps the first 800 characters of each text (ADR 0076). Mutations return
    the reply's ID, version and status, never its text. A Personal AI
    Connection in Hybrid mode (ADR 0077) does not list these actions; it finds
    them with `actions_search` and runs the read through `actions_read`, the
    draft through `actions_run`, and the send and the cancel through
    `actions_run_destructive`, so the external effect keeps its own client
    approval prompt. No new everyday direct tool is added.
11. **Events and notifications are metadata.** `support.message.received` and
    `support.message.changed` carry IDs, status and version. The assignee
    gets a `customer-reply` notification whose summary is the ticket subject.

## Consequences

A workspace can answer customers from the ticket and see the whole exchange
in one place, and an agent can do the writing while a person keeps the
decision to send. A customer who uses another mail provider writes an adapter
for one small port and a webhook that produces `InboundEmail`.

The plugin API gains the experimental `email.outbound` port, `support:send`
and `support:manage` for people, the service-only `support:mail`, and the
actions and events above. Hosts add the two permissions to their role map,
compose Support with `createSupportServerPlugin({ rolePermissions })` beside
an adapter, and mount the webhook. `serverPlugin` still works without the map:
it records mail and saves drafts but cannot send.

We accept these limits:

- Support replies are plain text only (the `email.outbound` port allows an
  optional `html` body for future transactional-mail consumers). HTML-only
  inbound mail keeps its preview, text beyond 50,000 characters and bodies the
  provider leaves out of the webhook are marked as cut, and attachments stay in
  the provider.
- One inbox per workspace, one recipient per reply, no CC.
- AgentMail takes no idempotency key on send, so a lost response is always an
  uncertain outcome for a person, as ADR 0036 expects.
- Threading trusts mail headers, as email does. Decision 9 states what that
  allows; a stricter rule, such as holding mail from unknown senders for
  review, is a later decision.
- Restored backups can hold queued or uncertain replies that must be
  reconciled against the provider before the worker resumes (ADR 0036).
- `remote-plugins` has its own Standard Webhooks verifier. It can move to
  core's in a later change.
