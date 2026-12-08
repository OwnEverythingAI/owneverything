# 0045. Messaging interactions: editing, deletion and reactions

- **Status:** Accepted
- **Date:** 2026-10-31
- **Supersedes:** ADR 0012's "messages are immutable" rule and its deferral of
  editing, deletion and reactions. Every other ADR 0012 decision stands.

## Context

Teams that live in Messages correct typos, retract messages posted in the
wrong place and acknowledge updates without adding a reply. ADR 0012 made
messages immutable and deferred these interactions. They change stored content,
so they need the same authority, ordering, retry and revocation rules as sends.

## Options considered

1. **Keep messages immutable.** Simplest, but people post corrections as
   follow-up messages and acknowledge with "+1" replies that add unread noise.
2. **Allow channel owners or workspace owners to moderate any message.**
   Useful for administrators, but gives owners a write path into private
   conversations they cannot read (ADR 0012 denies implicit private access).
3. **Author-only edits and tombstone deletion, plus per-member reactions.**
   Matches how people use team chat without widening who can touch content.

## Decision

1. **Authority.** Only the message's human author may edit or delete it, and
   only while they are a current workspace member with messaging write
   permission and current access to the conversation. Service-, agent- and
   other members' messages cannot be changed from these actions. Checks run in
   `authorize`, before customer overrides and receipt replay, so a revoked member
   cannot replay an earlier edit. Customers that need a stricter policy, such as
   an edit window, add it with an ordinary action override (ADR 0003); there is
   no policy setting in core.
2. **Versions and ordering.** Messages gain a `version`. Edit and delete require
   `expectedVersion`, lock the channel row like sends, and lock the message row.
   A stale version is a conflict. Sequence numbers never change, so read
   positions and unread counts keep ADR 0012's ordering guarantees.
3. **Editing** replaces the text and records `editedAt`. Mentions, the document
   link and existing notifications are unchanged; editing never notifies anyone.
   No edit history is kept in Messaging.
4. **Deletion** leaves a tombstone: empty body, no mentions or document link,
   `deletedAt` set. Thread replies remain attached to it. Reactions on it are
   removed and its notifications are acknowledged. Deleted messages do not count
   as unread and never match search. A deleted message cannot be edited or
   reacted to. Retrying a lost delete response with the same retry key replays
   its receipt.
5. **Reactions** are one row per member, message and emoji. Adding an existing
   reaction or removing an absent one succeeds without changing anything. Each
   reaction is one emoji grapheme; a message holds at most 24 distinct emoji.
   Reacting needs the same write access as posting, so viewers cannot react.
   Message reads return reader-relative counts (`mine`) without listing who
   reacted.
6. **Revoked members.** Removing someone from the workspace or a private
   channel stops them editing, deleting or reacting. Their earlier messages and
   reactions stay visible to people who still have access, like messages in
   ADR 0012. Restoring membership restores their ability to change their own
   messages.
7. **Events.** `messaging.message.edited`, `messaging.message.deleted` and
   `messaging.reaction.changed` publish identifiers and versions in the same
   transaction, never message text. Repeating a reaction that changes nothing
   publishes no event. The actor envelope and the action receipt are the audit
   record.

## Consequences

The browser shows edit, delete and reaction controls only on messages where the
server would accept them, and the three-second poll refreshes other readers.

Deletion is not erasure. Earlier action receipts, including the original send
and any edits, still hold the text, and database backups keep earlier copies.
Readers who already loaded the message may have seen it. Deployments with
compliance needs must still define a retention policy that includes receipts
and backups. Managed agents and service publishers cannot use these actions
until a later identity decision covers them.
