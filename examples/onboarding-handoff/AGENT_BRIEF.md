# Deliver a tested onboarding handoff plugin

## Request

When onboarding starts, post its handoff summary in each project channel whose
owner enables automated posts. Support channels created or enabled later. Use
an explicit service author and deliver once per channel/project, including
worker retries and restored installations.

## Inputs to inspect first

Read the installation's `plugins.json`, installed API snapshot, package versions,
role grants, and module composition. Ask for missing workflow choices after
inspecting these. Confirm Projects and Messaging are installed and plugin API
0.5.0 or later in the 0.5 series is available. Never infer access from a channel
name or automatically grant a service access to private content.

Read the public plugin, messaging, packaging and maintenance documentation.
This repository's implementation is an example; use the customer's own source
repository for their deliverable. Keep organization-specific details there.

## Supported implementation

- Import only `@owneverything/core`, `@owneverything/contracts`, and ordinary
  dependencies. Never import module implementations or query their tables.
- Use `ServerPlugin`, the event bus and named actions. Subscribe to
  `projects.project.created` and `messaging.channel.changed`.
- Use `messaging.service.channels` and `messaging.service.channel` for explicit
  grants, `projects.project.get` for the immutable onboarding snapshot, and
  `messaging.service.send` for service-authored plain text.
- Keep the service ID stable. Run with only `project:read`,
  `messaging:automate` and the plugin's delivery permission. Browser role grants
  for this plugin are empty. Recheck channel access before receipt replay.
- Validate event payloads and action outputs. Bound the summary and pagination.
  Use a stable channel/project retry key, not the triggering event ID.
- No model credential, gateway, direct external call, production migration or
  deployment is needed to implement the plugin.

## Acceptance checks

Run tests against a disposable database. Cover a won deal creating onboarding,
late channel enablement, private-channel access, an explicit service author,
concurrent retries, repeated channel events, regrant after revoke, wrong service,
wrong organization, agent/human attempts, owner demotion and missing modules.
Check that unauthorized calls fail before customer overrides and receipt replay.
Confirm the message and outbox event commit together. Service posts do not
mention users or generate inbox notifications.

Pack the plugin in its own directory. Install only its archive through a pinned
checksum manifest into a fresh candidate, after removing access to the author's
source. Run type checks, boundary checks and database tests. Demonstrate granting
access and reading the handoff in a signed-in browser. Preserve screenshots and
test output for review.

Upgrade while retaining the exact archive and manifest. Export with writers
stopped, then restore from the exported source into a new empty database. Verify
the message, grant, service identity, private access and retry receipt. Clearly
identify fixture upgrades separately from real release-to-release evidence.

## Reviewable delivery

Provide the source, tests, versioned archive, SHA-256, manifest entry with empty
role grants, evidence, installation commands, limitations, and rollback guidance.
A source PR is optional. Do not claim deployment from a successful candidate
build. The operator reviews the artifact and performs the documented database
preflight/migration and deployment. On incompatibility, preserve the existing
installation and report the failed contract; do not weaken checks to proceed.
