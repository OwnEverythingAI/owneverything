# 0012. Internal messaging

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

The workspace needs internal conversation around shared work, with private
content protected as carefully as document spaces. Messaging must remain an
ordinary plugin and work on a single self-hosted Node application and Postgres.
The collaboration plan calls for agent participants later, without requiring a
model gateway or agent runtime in the human messaging release.

## Decision

1. Messaging owns channels, participant grants, messages, read positions, and
   notifications. It uses the same authenticated action contracts, transaction
   runtime, retry receipts, and event bus as other modules. Optional project and
   document references are checked through public actions, never module imports.
2. Workspace channels are readable by current workspace members with messaging
   read permission. Private channels require an explicit grant; their creator
   manages membership with an expected channel version and cannot remove themself.
   Other workspace owners have no implicit private access. Direct conversations
   have exactly two participants and a unique unordered pair per workspace;
   they cannot be converted or expanded through sharing actions.
3. Current owners and editors with messaging write permission can create channels
   and post. Viewers can read, acknowledge notifications, and advance their own
   read positions. Current workspace membership and resource access are checked
   before customer overrides and mutation receipt replay. Private grants survive
   workspace removal but confer no access until membership is restored. Review
   these grants when reactivating a member. An already-authorized in-flight read
   may finish after revocation; previously delivered content cannot be recalled.
4. Messages are immutable plain text of at most 8,000 characters. A reply belongs
   to a root message in the same channel; nested threads are unsupported. A
   channel row lock serializes sends and sharing changes. Incrementing its message
   sequence in the send transaction gives committed messages a stable order and
   prevents a read cursor from skipping a late-committing earlier sequence.
   A composite foreign key keeps replies in their channel. Every mutation uses
   a retry key; sends, notifications, and outbox publication commit atomically.
5. Read positions advance monotonically through a client-observed channel
   sequence. They cannot exceed the server's latest committed sequence. Channel
   unread counts include replies and exclude the reader's own posts. Opening a
   channel does not silently mark unseen threads read. The explicit Mark all read
   action also acknowledges notifications through that sequence. These monotonic
   acknowledgements do not need optimistic versions; membership changes do.
6. Explicit mentions target current conversation participants, up to 20 per send.
   Mentions and incoming direct messages create one notification per recipient
   and message, excluding the sender. The inbox reads message content through
   current channel access; it stores references, not a second content copy.
   Losing access hides its notifications and prevents acknowledgement/replay.
   A notification acknowledgement does not move the channel read position.
7. The browser polls the existing same-origin authenticated action API every
   three seconds while visible. Every poll resolves the session, membership,
   and resource access; there is no raw outbox stream or separate websocket
   authorization path. History and search are paginated. The client catches up
   through additional pages when a burst exceeds one page, retains loaded
   history, and refreshes reply counts. Permission or request errors clear the
   affected visible results. Transport can change later behind the same actions.
8. A document link stores its ID, without copying its title, file, or text into
   the message. The sender needs document access when sending. Each reader must
   pass the document action's own current access check to open its preview.
   Project references likewise grant no project access. Message bodies can still
   contain information deliberately typed by their authors; references do not
   prevent a person from manually disclosing content.
9. Messages retain an explicit Actor and an author-name snapshot. Only current
   human memberships can invoke messaging in this release. Service or agent
   actors are not given fake human accounts or blanket access. Automated posts
   and agent workflows need a subsequent identity/authorization decision.

## Consequences

Managed and self-hosted installations use the same plugin and Postgres tables.
The existing database backup includes messaging history, grants, read markers,
and inbox state. Polling trades modest latency and repeated queries for a small,
portable operational footprint. It is not a high-volume chat transport or an
instant revocation guarantee. Load-test active users and long loaded histories
before increasing deployment scale.

Retention and deletion policy remain production decisions. Messages and action
receipts currently retain content; outbox events contain identifiers and sequence
metadata, not message text. There is no message editing/deletion, channel archive,
owner transfer, group DM, attachment upload, reaction, presence, typing indicator,
email/push notification, automated onboarding post, or model execution in this
slice. Private channel ownership must be considered during offboarding.
