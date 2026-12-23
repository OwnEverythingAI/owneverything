# `@owneverything/mod-studio`

Content Studio for OwnEverything: memory-grounded multi-channel drafting, immutable media assets over `ObjectStoragePort`, visual editorial calendar, UTM link builder wired to Capture forms, deterministic manual copy/export, approval-gated external publishing (`studio.publish.worker`), and human-reviewed learning promotions into Business Memory.

## Architecture

- **Campaigns (`studio_campaigns`)**: Group drafts and UTM links by initiative, goal, and default `utm_campaign`.
- **Multi-Channel Drafts (`studio_drafts`)**: Support `linkedin`, `x`, `shorts_script`, `reddit`, `newsletter`, `blog`, and `custom` channels with structured body JSON, Memory reference snapshots, IANA time zones, editorial statuses, optional `externalKey` / `batchTag` for headless pipelines, and scheduled timestamps.
- **Immutable Media Assets (`studio_assets`, `studio_draft_assets`)**: Direct-to-storage presigned uploads (`studio.asset.requestUpload` -> `PUT` -> `studio.asset.complete`) with server-side magic-byte/codec verification, SHA-256 verification, immutable versioned promotion (`assets/<id>/v<version>`), workspace storage quotas, and ephemeral signed preview URLs (`studio.asset.previewUrl`).
- **UTM Link Builder (`studio_utm_links`)**: Normalizes UTM parameters, removes pre-existing `utm_*` query parameters case-insensitively, builds `/p/f/:slug` Capture form links against the configured `publicBaseUrl`, and enforces HTTPS + SSRF protections (plus optional `allowedLandingHosts`) on external landing URLs.
- **Manual Copy & Export (`src/export.ts`)**: Deterministic `markdown`, `json`, and `text` export generation with path-sanitized filenames and `<= 280`-character `x` thread chunking (`k/N ` prefixes).
- **Approval-Gated External Publishing (`studio_publisher_connections`, `studio_destinations`, `studio_publications`, `studio_publication_attempts`, `src/worker.ts`)**:
  - Owner-only publisher connection management (`studio:manage`, `governanceExcluded: true`) with AES-256-GCM credentials bound to `(organizationId, connectionId, secretVersion)`.
  - Discovered destinations default to `dryRunOnly: true` until explicitly promoted to live by a workspace owner.
  - `studio.publication.prepare` freezes an immutable outbound snapshot (excluding internal `notes`, locking attached media `FOR SHARE`, and binding `dryRunOnly`, destination pins, and `authorizationGeneration` into a SHA-256 `contentFingerprint`).
  - `studio.publication.queue` (`studio:publish`, `externalSend: true`, `alwaysRequireAgentApproval: true`, `allowPolicyGrant: false`) requires explicit human approval for delegated callers and a verified `ExecutionAuthorization` before `studio.publish.worker` dispatches.
  - Ships two reference adapters: signed HTTPS Webhook Bridge (`./webhook`) and Buffer GraphQL BYOS (`./buffer`).
  - `studio.publish.worker` enforces Emergency Pause, ADR 0086 Send Barrier, live `ExecutionAuthorization` + fingerprint + dry-run drift checks, stable publication-scoped idempotency keys, lease heartbeats, and crash reconciliation.
- **Learning Proposals (`studio_learning_promotions`)**: Tracks `proposed`, `promoted`, and `rejected` learnings so agent proposals never mutate Memory directly without explicit human approval.
