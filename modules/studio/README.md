# `@owneverything/mod-studio`

Light Content Studio for OwnEverything: memory-grounded multi-channel drafting, visual editorial calendar, UTM link builder wired to Capture forms, deterministic manual copy/export, and human-reviewed learning promotions into Business Memory.

## Architecture

- **Campaigns (`studio_campaigns`)**: Group drafts and UTM links by initiative, goal, and default `utm_campaign`.
- **Multi-Channel Drafts (`studio_drafts`)**: Support `linkedin`, `x`, `shorts_script`, `reddit`, `newsletter`, `blog`, and `custom` channels with structured body JSON, Memory reference snapshots, IANA time zones, editorial statuses, and scheduled timestamps.
- **UTM Link Builder (`studio_utm_links`)**: Normalizes UTM parameters, removes pre-existing `utm_*` query parameters case-insensitively, builds `/p/f/:slug` Capture form links against the configured `publicBaseUrl`, and enforces HTTPS + SSRF protections (plus optional `allowedLandingHosts`) on external landing URLs.
- **Manual Copy & Export (`src/export.ts`)**: Deterministic `markdown`, `json`, and `text` export generation with path-sanitized filenames and `<= 280`-character `x` thread chunking (`k/N ` prefixes).
- **Learning Proposals (`studio_learning_promotions`)**: Tracks `proposed`, `promoted`, and `rejected` learnings so agent proposals never mutate Memory directly without explicit human approval.
- **Zero Background Workers**: Phase 4A registers no background worker loops or scheduled jobs.
