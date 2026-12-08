# 0015. Configuration is an input to built-in policy actions

- **Status:** Accepted
- **Date:** 2026-10-27
- **Supersedes:** The exclusion of a template database in ADR 0009, decision 2. Its handoff, idempotency and snapshot rules remain in force.

## Context

ADR 0003 rejected configuration-only customization and made versioned plugins
the customization contract. The proposal (§6.5) then makes typed configuration
the first choice for supported adjustments: edit settings or ask an agent,
validate, preview, publish an immutable revision, and revert. Its roadmap
promises a configuration editor with publication, audit history, and revert.

Customer policy already has an executable home. Projects exposes
`projects.onboarding.template` and `projects.onboarding.assign`; Support exposes
`support.intake.template`, `.route`, and `.assign` (ADRs 0009 and 0010). A
customer plugin wraps or replaces each with one explicit override and may call
the built-in handler once through `next()`. Without a rule, a configured
onboarding template held in the database and a plugin override of the same
action are two mechanisms for one policy. Nothing says which wins, how a
snapshot records which applied, how export materializes configuration, or how
an upgrade treats a revision whose schema changed.

## Options considered

1. **Configuration replaces overrides for supported knobs.** One mechanism per
   knob, but a customer who outgrows a setting must discard it and rewrite the
   whole policy as a plugin. Overrides would no longer be uniform across actions.
2. **Independent mechanisms with last-writer semantics.** Whichever changed most
   recently wins. Simple to describe, but behavior depends on edit history, a
   code deploy can silently disable published configuration, and snapshots
   cannot explain results.
3. **Configuration as input to built-in handlers, overrides layered above.**
   The built-in handler reads configuration; the override contract is unchanged.
   Precedence is fixed by composition, not by timing.

## Decision

Option 3. Precedence is **plugin override > configured built-in > hard-coded
default**.

1. **Owned, versioned schemas.** The plugin that owns a policy action declares
   its typed configuration schema with zod: Projects an onboarding template,
   Support intake defaults. Schemas are versioned and live in
   `@owneverything/contracts` beside the action contracts, so they are part of
   `PLUGIN_API_VERSION`. A schema change is an API change.
2. **Immutable revisions in core.** Core stores append-only, workspace-scoped
   configuration revisions, each with key, schema version, content, actor,
   timestamp, and the receipt of the publishing action. Read and publish are
   ordinary actions with retry keys and the expected current revision. Revert
   publishes a new revision from earlier content, validated against the
   current schema. Publication has its own permission, separate from business
   writes: authority to propose or perform business work does not grant
   authority to change configuration.
3. **Built-in handlers apply configuration.** The default handler reads the
   current revision in the invoking transaction and applies it, falling back to
   the hard-coded default when none exists. An override wraps or replaces that
   handler exactly as today. Calling `next()` returns the configured result,
   which the override may adjust; a replacement that never calls `next()`
   ignores configuration. Customer policy stays in explicit plugins.
4. **Snapshots name their configuration.** Policy snapshots (the onboarding
   `template`/`assignments` snapshot and Support's `policy`) record the revision
   ID and schema version that produced them. Existing records keep working with
   a null revision. Later publication never alters historical work.
5. **Export materializes; the database stays authoritative.** Export (proposal
   §7.3) writes configuration revisions as versioned files in the customer
   repository. The database remains the live store. Synchronizing edits from the
   repository back into a running installation is deferred to a later ADR;
   offering both editing paths without that design creates competing sources
   of truth (proposal §7.1).
6. **Upgrades migrate or block.** A release that changes a schema ships a
   configuration migration function with the action contract. The maintenance
   job that runs database migrations runs it and appends the migrated revision;
   prior revisions remain unchanged. If any current revision cannot be migrated,
   the upgrade is blocked, never silently reset (proposal §7.2).

The first concrete configuration is the onboarding template, implemented when
the customization-loop roadmap step starts. This ADR decides the model only.
A visual rules builder, arbitrary script evaluation, and a generic object
builder are out of scope.

## Consequences

A customer can change a supported setting without a build, and a plugin can
still start from the configured result instead of re-implementing it. Snapshots
show which configuration shaped a record; discovery and the pinned installation
manifest identify the override plugin and version in effect.

ADR 0009 excluded a template database from its slice; this decision adds a
generic revision store in core rather than a Projects-specific template table.
ADR 0003 places configuration in the customer repository; here the repository
holds exported revisions while the database holds the live history.

We commit to maintaining configuration schemas as public API surface, revision
storage and its publication permission, a migration function for every schema
change, and revision fields on every policy snapshot. Each new configurable
policy adds all four. The editor, preview, and approval flow remain
implementation work and need concrete use before they are generalized.
