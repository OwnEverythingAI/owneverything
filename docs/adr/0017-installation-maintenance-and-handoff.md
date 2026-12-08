# 0017. Installation preflight and portable handoff

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

ADRs 0003, 0007 and 0013 promise upgrades without a customer fork, but migration
callbacks alone cannot describe the complete candidate before one callback
writes. The API snapshot describes contracts, not the installed composition or
applied database history. ADR 0015 also requires checking current configuration
before changing schema.

## Decision

A versioned JSON installation manifest records the installed host release,
ordered plugins and versions, enabled module names, explicit role grants,
action override owners, API surface, configuration schemas, and all applied
migration journal timestamps and checksums. Capture uses the installed build;
check runs from the candidate and reads the still-unmigrated database. Files
are created exclusively, so recording a candidate never overwrites the baseline.

Plugins with migrations expose their Drizzle folder as `migrationsFolder` in
addition to the existing callback. Preflight reads every active folder before
running any callback. Missing metadata, edited or removed history, stale
manifests, removed plugins/modules, changed role grants/override ownership or
plugin order, incompatible composition, and breaking API changes block the
upgrade. Retained journals for previously disabled plugins are recorded but
not migrated. New modules and append-only SQL are allowed. Version 1 supports
stable numeric host releases; prereleases require a later format decision.

The migration job independently checks all described active journals and current
configuration before DDL. Configuration definitions are registered by their
owning plugin. A pure conversion function must produce valid current-schema
content or preflight blocks. Successful conversions append service-authored
revisions with audit receipts and outbox events in one transaction; old
revisions remain intact. Configuration for disabled plugins is retained.
Legacy low-level `platform.migrate()` callbacks remain callable without folder
metadata; the guarded installation commands refuse them until the metadata is
added. This preserves the existing plugin API without claiming opaque migrations
have been checked.

Operators stop web/worker writes and run one maintenance job; no distributed
online-upgrade protocol or automatic down migration is introduced.

Export produces a private directory containing the manifest, a PostgreSQL
custom-format dump, materialized configuration history, and Git-tracked plus
non-ignored customer source with its lockfile. `.env` files are excluded;
operators provision secrets separately. The dump and configuration files share
one exported PostgreSQL snapshot. All payload files have a SHA-256 inventory.
Restore verifies it before writing and only accepts an empty database. The
dump preserves application permissions, identity rows, receipts, files,
revision history and plugin-owned data. Database roles and PostgreSQL ACLs are
provisioned by the destination operator (`--no-owner --no-acl`).

## Consequences

The acceptance proof uses a pinned historical host checkout and the current
candidate, with byte-identical customer plugins and tests. It performs a real
SQL upgrade, exports, restores to a separate database, and reruns the tests
from a copy of the exported source. The historical baseline predates the
manifest command, so a small baseline-only inventory script uses that host's
own API and journals; the candidate uses the supported preflight.

Until standalone packages are published, the exported source includes the
monorepo and customer template. This proves code and data portability inside
the supported workspace distribution, not a registry installation or a
rolling container deployment. Checksums detect corruption, not maliciously
re-signed bundles. Backups include authentication records and private content;
operators store and transfer them as sensitive customer data.
