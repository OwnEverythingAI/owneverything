# 0034. Conversation memory and Slack capture

- **Status:** Accepted
- **Date:** 2026-10-30
- **Extends:** ADRs 0003, 0007, 0016, 0023 and 0026. Native messaging permissions
  and the operator-started, read-only MCP transport remain unchanged.

## Context

External customers may continue using Slack Connect while a company moves its
support and implementation work into this workspace. Importing a conversation
must not silently make private source text available to every employee or agent.
The useful first boundary is captured evidence → reviewed brief → linked work.

## Decision

1. An optional Memory plugin owns capture channels, source messages, threads and
   implementation briefs. A live workspace owner explicitly enables a source
   channel and becomes its capture owner. Only that person can read the raw
   transcript or prepare its brief. Other workspace owners have no implicit
   transcript access. This release does not synchronize Slack membership or
   claim that local workspace roles prove membership in a Slack channel.
2. An inbound Slack adapter verifies HMAC signatures on exact, bounded request
   bytes and checks the five-minute timestamp window. The composition root binds
   one app, Slack team and bot identity to one local organization. Incoming JSON
   cannot select a local organization or acting principal. The service action is
   available only to the explicitly trusted `memory.slack` service. Browser roles
   never receive `memory:capture`. There are no external calls in transactions.
3. Only enabled channels with a current responsible owner/editor accept new
   source content. Messages retain Slack IDs, timestamps and text, not raw events,
   file bodies, credentials or bot-generated messages. Receipt keys deduplicate
   event deliveries; source timestamps/revisions deduplicate different events
   carrying the same message. Deletion tombstones cannot be resurrected by a late
   create or edit. Channel-row locks serialize capture, review and revocation.
4. Drafting is explicit human work in this slice. A brief records the problem,
   confirmed constraints, acceptance criteria and unanswered questions. Saving a
   draft withdraws any previous publication. Publishing checks the exact saved
   version and source version, records the reviewer, and shares the brief with
   current workspace members who have `memory:read`. The reviewer may name one
   agent identity. This is an intentional disclosure of the reviewed brief;
   publishing does not give readers access to the underlying transcript.
5. Approval may invoke `support.ticket.create` through its public action in the
   same transaction. The ticket, review, receipt and outbox events commit or roll
   back together. The thread retains one ticket reference across subsequent
   approvals. The ticket contains an opaque brief reference and generic subject,
   not a copied transcript or brief, so source corrections do not leave a second
   sensitive content store. Optional company/project links use Support's existing
   validation. Linking to a ticket does not grant permission to read that ticket.
6. Every accepted source mutation withdraws publication. A correction/deletion
   also erases the stored draft, while a new message retains it for re-review.
   Pausing a channel withdraws published access and invalidates its approvals;
   resuming cannot silently restore them. App revocation, bot departure, channel
   unsharing, archival/deletion and ID changes disable affected configured
   sources when the relevant events are delivered. Renamed IDs require explicit
   reconfiguration. Already delivered content cannot be recalled.
7. `memory.brief.get/list` expose only current, approved briefs from active
   channels with a current responsible owner/editor. An agent must also match
   the explicitly named identity. Registered managed agents additionally pass
   the existing enabled-identity/responsible-member check; disabled or foreign
   identities cannot fall back to operator trust. The existing MCP server exposes
   these read actions without granting transcript access or write authority.
8. Source text and briefs are never included in Memory's mutation results or
   metadata-only outbox events. Receipts retain result IDs, versions and hashes,
   not superseded source/brief bodies. Source messages and current briefs are
   ordinary Postgres data included in backups. Prior backups and copies retained
   by authorized readers require their own retention procedures.

## Consequences and limits

Customers can keep using Slack Connect while the workspace owns reviewed context
and work. This is capture and handoff, not Slack federation or a replacement chat
client. Installation uses operator configuration rather than OAuth, and requires
the Slack app to be installed and invited to selected channels. The HTTP handler
acknowledges only after a durable action completes; slow or failed requests rely
on Slack retries, with no promise of lossless delivery or automatic reconciliation.

Capture starts when enabled. History, missed events, files, Slack DMs, replies
back to Slack, AI drafting, semantic search, general personal-memory ownership,
guest collaboration, source-owner transfer, and automatic code execution are
future capabilities. Paused/offline capture can miss source mutations; review
must consult Slack when freshness or completeness matters. Retention schedules
and bulk purge are not implemented. The new actions and module are additive;
existing source schemas, permissions and messaging actions are unchanged.
