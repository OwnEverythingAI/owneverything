# 0103. Studio media assets, publisher connections, visual approvals, and resumable publishing

- **Status:** Accepted
- **Date:** 2026-12-23
- **Extends:** ADR 0001 (Apache 2.0), ADR 0002 (Module isolation), ADR 0023 (Capability ports), ADR 0024 (Explicit provider adapters), ADR 0070 (Open integration packs boundary), ADR 0082 (Always-on Fly Machines and idle-sleeping Neon), ADR 0086 (Send barrier), ADR 0089 (Typed workspace connections), ADR 0095 (Workspace approval policy), ADR 0099 (Desktop secret storage), ADR 0102 (Object storage capability port)

## Context

Content Studio (`@owneverything/mod-studio`) initially shipped text-only multi-channel drafting, an editorial calendar, UTM link management, manual export, and Business Memory learning promotion. Operating real content workflows—human-authored social drops, local desktop video production pipelines, and headless programmatic media workers—reveals four missing capabilities:

1. **Immutable media storage and visual QA:** Drafts need attached videos, single images, thumbnails, and ordered multi-slide carousels backed by verified bytes rather than ad-hoc links.
2. **Decoupled creative formats vs. publishing destinations:** A single creative draft (for example a short vertical video or carousel) routinely fans out to multiple destinations across different providers (direct native APIs, external schedulers, or custom publisher webhooks).
3. **Human-in-the-loop visual approval before external publishing:** Every external publication initiated by an agent, automation, or programmatic producer must pause in the Approvals Inbox with a frozen, tamper-proof payload snapshot and full visual review (playable video and carousel slides).
4. **Resumable, crash-safe publishing without double-posting:** Multi-step media imports, scheduled dispatches, credential rotations, Emergency Pause, and database rollback send barriers require explicit stateful provider adapters and durable attempt checkpoints that sit outside ADR 0070's declarative `app.json` v2 boundary.

## Options considered

1. **Model social publishers as `app.json` v2 declarative integration packs (ADR 0070).** Avoids new ports, but ADR 0070 explicitly excludes stateful binary uploads, chunked offsets, container polling, and crash reconciliation.
2. **Embed media rendering and third-party scheduler engines directly in core.** Violates ADR 0003 and Apache 2.0 licensing boundaries (copyleft schedulers cannot be vendored) and bloats core runtimes.
3. **Explicit `StudioPublisherAdapter` ports, normalized Connections → Destinations → Publications schema, ADR 0095 prepare/queue approval split, and an idle-safe resumable publish worker (chosen).** Keeps heavy media rendering external (via paired desktop or headless worker producers) while OwnEverything governs storage, visual QA, approvals, receipts, and safe multi-provider publishing.

## Decision

Option 3.

### 1. Hard responsibility boundary

- **External producers (outside core):** Domain curation, image/slide rendering, video compositing, and generative AI media calls run on `paired_desktop` (local granted folder + trusted sidecar artifact-upload bridge) or as authenticated headless server-side workers.
- **OwnEverything Studio (inside `@owneverything/mod-studio`):** Campaigns, Business Memory grounding, immutable media assets (`studio_assets`, `studio_draft_assets`), visual QA, Approvals Inbox review, safe resumable publishing, and attribution links.

### 2. Normalized Studio schema

All new tables use composite `(organization_id, id)` primary keys, organization-scoped foreign keys, `bigint` byte sizes, and optimistic `version` columns:

- **`studio_assets`:** Finalized immutable media metadata (`kind`, `filename`, `storage_key`, `storage_version_id`, `etag`, `mime_type`, `byte_size`, server-verified `sha256`, `width`, `height`, `duration_ms`, `codec_summary`, `status`, `expires_at`). Deletion fails closed (`CONFLICT`) while referenced by any active, queued, or scheduled publication.
- **`studio_draft_assets`:** Join table linking drafts to assets with `role` (`primary | carousel_item | thumbnail`), `sort_order`, and `alt_text`, enabling asset reuse and ordered carousels.
- **Additive `studio_drafts` columns:** Nullable `external_key` (unique per organization where non-null) and indexed `batch_tag` for idempotent headless producer upserts and batch QA/supersede.
- **`studio_publisher_connections`:** Typed provider connections (`provider`: `buffer | postiz | webhook | youtube | meta | linkedin | tiktok | x`; `provider_mode`: `direct | scheduler | external_bridge`; `auth_mode`: `oauth2 | api_key | system_user_token | webhook_hmac`), sealed AES-256-GCM credentials (`credentials_encrypted` with AAD `[organizationId, id, "studio-publisher-creds", secretVersion]`), `secret_version` (incremented on routine OAuth token refresh), and `authorization_generation` (incremented only on material authority changes: disconnect/reconnect, API key or System User rotation, `base_url` change, external account switch, or scope downgrade). Managed strictly by owners (`studio:manage`, `agentInvocable: false`, `personalAiCallable: false`, `automationCallable: false`).
- **`studio_destinations`:** Discovered channels per connection with `canonical_platform_account_id` + `identity_confidence` (for cross-provider duplicate-publishing warnings), `capabilities_json`, `enabled`, and `dry_run_only` (**default `true`** on every newly discovered destination until an owner explicitly flips it live).
- **`studio_publications`:** Immutable prepared revision per destination with optional `batch_id`, `external_key` (unique per org), `batch_tag`, pinned `authorization_generation` + `pinned_external_channel_id`, `scheduling_mode` (`immediate | owneverything_scheduled | provider_scheduled`), `payload_snapshot_json` (frozen copy, finalized asset refs with `storageVersionId` + verified `sha256`, UTM URL, and typed platform options), canonical `content_fingerprint`, required `execution_authorization_id` once queued, worker lease fields (`lease_token`, `lease_expires_at`), status lifecycle (`prepared`, `queued`, `preparing_media`, `waiting_for_media`, `dispatching`, `provider_processing`, `scheduled_at_provider`, `requires_user_action`, `partially_published`, `published`, `dry_run_succeeded`, `failed`, `uncertain`, `paused_policy_revoked`, `canceled`), and sanitized error/receipt fields.
- **`studio_publication_attempts`:** Durable per-attempt journal with AES-256-GCM sealed resumable checkpoint state (`checkpoint_encrypted`) and idempotency keys.

### 3. Explicit `StudioPublisherAdapter` port (ADR 0024)

Each publisher adapter registers an explicit port (`studio.publisher.<provider>`) implementing `discoverDestinations()`, `preflight()`, `advance()` (one bounded step outside any DB transaction), optional `reconcile()`, and optional `cancelScheduled()`.

- Phase 2A ships two adapters proving both external-bridge and BYOS-scheduler modes:
  - **`studio.publisher.webhook` (External Publisher Bridge):** Signed HMAC-SHA256 webhook handoff (`dispatch` + optional `reconcile`) allowing workspaces with specialized native workers to sit behind Studio's Visual QA, Calendar, `dry_run_only`, and Approvals Inbox. Enforces `safeOutboundFetch` (`allowHttp: false` on public hosts, optional operator-configured `OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS` for self-hosted deployments only).
  - **`studio.publisher.buffer` (Buffer BYOS):** GraphQL destination discovery and URL-pull post publishing with explicit `requires_user_action` handling for notification-only channels.
- Later phases add Postiz (strictly external HTTP client, respecting Apache 2.0 vs. AGPL-3.0) and Direct Native OAuth/System-User adapters (YouTube, Meta IG/FB, LinkedIn, TikTok, X).

### 4. Governance, visual review, and worker safety

- **Permissions:** Adds `studio:publish` (owner, editor) and `studio:manage` (owner only) alongside existing `studio:read`, `studio:write`, and `studio:promote`.
- **Prepare → Queue split:**
  - `studio.publication.prepare` (`internal_write`, `agentInvocable: true`, `personalAiCallable: true`) runs adapter `preflight()`, checks canonical destination collisions, and freezes `payload_snapshot_json` + `content_fingerprint`.
  - `studio.publication.queue` (`external_effect`, `externalSend: true`, `alwaysRequireAgentApproval: true`, `allowPolicyGrant: false`, `editableApprovalFields: []`, `hasCircuitBreaker: true`) pins `contentFingerprint`, `destinationId`, and `authorizationGeneration` in `approvalPolicyFacts`, and returns an `ApprovalSummary` linking to the **Studio Publication Review** record view (`{ module: "studio", type: "publication", id }`) so reviewers inspect full video playback, inline carousel `MediaAssetStrip`, frozen copy, destination, and `dry_run_only` status before approving.
- **Worker safety (`studio.publish.worker`):**
  - Enforces `destination.dry_run_only` (runs preflight/readiness and records `dry_run_succeeded` with zero external write HTTP calls).
  - Enforces workspace **Emergency Pause** on every execution basis—including `direct_human`—and verifies `authorization_generation`, enabled destination status, and ADR 0086 send barrier (`requiresSendBarrierClear: true`) before every external step.
  - Implements `nextWakeAt` for ADR 0082 zero-idle-query discipline across scheduled publications, retry backoff, active polls, lease expiries, and stale pending-upload cleanup.
  - Supports explicit `uncertain` resolution (`reconcile`, confirm published + attach URL, confirm not published, or prepare replacement requiring new approval)—never blind retry on unknown remote outcomes.
- **Paired desktop artifact bridge:** Local render scripts run without OwnEverything tokens; the trusted desktop sidecar validates path containment, drives `studio.asset.requestUpload` → direct upload → `studio.asset.complete`, scrubs signed URLs from logs/transcripts, and returns only `assetId`.
- **Trust Grants deferred:** Destination-scoped ADR 0095 Trust Grants remain disabled (`allowPolicyGrant: false`) in Phases 1–2 and require a separate ADR amendment in Phase 4.

## Consequences

- Studio supports full media QA, multi-destination fan-out, visual Approvals Inbox review, and crash-safe publishing across local desktop, self-hosted, and managed cloud topologies.
- Existing Phase 4A text drafting, calendar, UTM links, manual export, and learning promotions remain backward-compatible and continue working with zero external storage or publisher accounts configured.
