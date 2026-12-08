# 0020. Explicit channel grants for service publishers

- **Status:** Accepted
- **Date:** 2026-10-28
- **Supersedes:** ADR 0012's human-only authorship restriction for explicitly granted service posts. Human messaging and private membership rules remain unchanged.

## Context

An independently installed onboarding plugin needs to publish a handoff into a
project channel. Human impersonation and a service with blanket channel access
would undermine the existing messaging authorization boundary.

## Decision

Messaging exposes a general service-publisher extension. A channel's human
owner, with current owner/editor workspace membership and messaging write
permission, may grant or revoke an exact service ID. This is available for
workspace and private channels, never direct conversations. Changes require an
expected channel version, an action receipt, and a transactional channel event.

A trusted server-side service principal needs `messaging:automate` plus a stored
grant for the same organization, channel and service identity. This permission
is not a browser role permission. Service actions expose granted channel
metadata and plain-text posting, not message history, mentions, document links,
channel creation or membership management. Services cannot act as humans or
agents. The current channel owner must still have an owner/editor membership;
offboarding or demotion disables the grant until that membership is restored.
Review or revoke retained grants before restoring membership.

Service sends lock the channel row, serializing with grant changes and ordinary
message sequencing. Authorization runs before overrides and receipt replay.
Messages retain the service actor and an explicit service display name; their
outbox event and receipt commit in the same transaction. Revocation prevents
subsequent sends and receipt replay, but cannot recall committed posts. A send
already authorized while a membership is being changed may finish.

The example onboarding plugin subscribes to project creation and channel
changes through the bus, reads projects through public actions, and posts only
the immutable onboarding summary. It does not import other modules or query
their tables. Each authorized linked channel receives at most one handoff via a
channel/project retry key. Channels created or enabled later receive the same
handoff. Channel creation remains an explicit human action. Re-granting access
does not repeat a delivered handoff. Multiple linked channels can each opt in.

## Consequences

This adds a reusable extension point rather than embedding onboarding policy in
Messaging. The plugin API advances additively to 0.4.1 so the plugin rejects
older hosts without the extension. Plugins remain trusted code, not sandboxed.
The grant controls actions, not malicious SQL by an installed plugin.
No agent credential issuance, model runtime, gateway or automatic deployment is
introduced. Service posts deliberately do not create mention notifications.
