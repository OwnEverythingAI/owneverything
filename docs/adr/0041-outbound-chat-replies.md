# 0041. Outbound chat replies

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0004, 0007, 0023 and 0034. Applies the uncertain-send rules
  of ADR 0036 to chat. Inbound capture, brief review and retrieval are unchanged.

## Context

Memory (ADR 0034) captures selected Slack threads and turns them into reviewed
briefs, but it cannot answer the customer where they asked. People copy text
back into Slack by hand, and the workspace keeps no record of what was said on
its behalf. The [V1 operating loop](../v1-operating-loop.md) needs reviewed work
to report back to the source thread.

A chat post is an external effect. It cannot share a database transaction,
Slack offers no idempotency key for `chat.postMessage`, and a Slack Connect
channel can include people outside the company. A wrong, duplicated or
unauthorized post cannot be recalled by this product.

## Options considered

1. **Post from the approval action.** Simple, but it makes an external call
   inside a transaction and turns every retry into a possible duplicate.
2. **A general chat connector** with recipients, DMs and channel creation.
   Larger than the use case and lets model output choose an audience.
3. **A narrow reply port, durable reply rows and a leased worker,** reusing
   Inbox's save-then-approve and uncertain-send rules. More moving parts than
   option 1, but each part already has a precedent in the repository.

## Decision

We adopt option 3.

1. **Port.** The experimental `memory.outbound` port has one operation: post one
   bounded plain-text message (at most 4,000 characters) as a reply in a known
   thread, given the source team, channel and thread timestamp, and resolve the
   provider message ID. There is no recipient, DM, channel-creation, edit or
   delete capability. Any failure throws; callers never interpret a failure as
   "not sent".
2. **Slack adapter.** `@owneverything/mod-memory/slack-outbound` provides the
   port. The composition root injects the Slack team ID and a bot token that
   needs only `chat:write` (ADR 0023: the adapter never reads the environment,
   and the token is never stored in business tables). It refuses other teams,
   calls only `chat.postMessage` with `thread_ts`, `reply_broadcast: false` and
   unfurling off, escapes `&`, `<` and `>` so approved text posts literally
   (no `@channel`, mentions or link markup), bounds and validates the response,
   and reports failures as codes from a fixed list. Provider text is untrusted
   and never echoed or stored.
3. **Durable replies owned by Memory.** A reply row belongs to one captured
   thread and records its exact text, status, version, creator, approver,
   approved source version, provider message ID and optional opaque Support
   ticket and Projects task references. The thread ID is also the brief ID, so a
   reply always states which brief it is about. References are validated only
   through `support.ticket.get` and `projects.task.get` and grant no access.
4. **Human save, then approve the saved version.** Only the thread's capture
   owner, as a current owner/editor holding the new `memory:reply` permission,
   can list, save, approve, cancel or reconcile replies. Approval names the
   exact reply version and the thread's source version, and requires an enabled
   channel and remaining source messages. Approved text is immutable; editing a
   draft or cancelled reply returns it to draft. Agents cannot create or approve
   replies in this slice. A later proposal-application flow may create drafts
   through these actions under its own ADR.
5. **Worker.** `runMemoryReplyOnce` (run by `pnpm memory-worker`) acts as the
   `memory.outbound` service, the only holder of service-only `memory:send`.
   Claiming a queued reply takes the channel lock, rechecks authority and sets a
   60-second durable lease. Immediately before the provider call it rechecks the
   lease (with at least 30 seconds left, more than the 15-second adapter
   timeout), the reply version, channel enablement, the source version, the
   capture owner's and approver's live membership and grants from the injected
   installation role map, and that the approver is still the capture owner.
   Omitting the role map disables worker authority. The call happens outside
   any transaction; the provider message ID is committed afterwards.
6. **Uncertain outcomes are explicit.** Provider errors, invalid responses,
   expired leases and lost responses leave the reply `uncertain`. It is never
   retried automatically. The capture owner checks the Slack thread and records
   "posted" with the message timestamp, or "not posted", against the expected
   version. Cancellation is allowed only before a worker claims the reply.
   Revocation stops future claims and pre-call checks; it cannot recall a post.
7. **Invalidation.** Pausing a channel, inbound source disconnection (ADR 0034),
   any accepted source change after approval, and the capture owner losing
   membership, role or grants all block sends. A blocked reply becomes
   `cancelled` with a reason and can be edited and approved again.
8. **Data.** Reply text is ordinary Memory data, included in backups and
   retained after sending. Events are metadata only: the new
   `memory.reply.changed` carries ID, thread ID, status and version. Mutation
   results and receipts never include reply text.

## Consequences

Customers can receive reviewed answers in the Slack thread they already use,
and the workspace keeps an auditable record of each post and who approved it.
The plugin API gains one experimental port, one permission for people, one
service-only permission, nine actions and one event; this is additive plugin API
**0.4.6**. Existing Memory actions, schemas and events are unchanged, and
`serverPlugin` remains available without worker authority.

Operators run a separate worker and keep the bot token with other deployment
secrets. Slack app policies, channel membership and Slack Connect rules still
decide whether a post succeeds; the product does not verify them in advance.
Restored backups may contain queued or uncertain replies that must be
reconciled against Slack before the worker resumes. Posts appear as the Slack
app, not as the approving person.

Limits: Slack only, one installation per deployment, text only, no files,
formatting, mentions, edits, deletions, DMs or broadcast to channel. The bot's
own posts are not captured back as source messages. Model drafting, automatic
replies from proposals or runs, and a second adapter (which would promote the
port to stable) are future work.
