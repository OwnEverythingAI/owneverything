# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases use
[Semantic Versioning](https://semver.org/) with the pre-1.0 rules described in
[CONTRIBUTING.md](CONTRIBUTING.md#releases). The plugin API is versioned
separately by `PLUGIN_API_VERSION`.

## [Unreleased]

These changes are unreleased. Release tags are cut from `main` through the
maintainer procedure in `CONTRIBUTING.md`.

### Changed

- **Desktop app branding renamed to OwnEverything.** Renamed the desktop app
  display name, window title, macOS `.app` bundle (`OwnEverything.app`), DMG
  volume name, tray labels, and sign-in copy from `OwnEverything Desktop` to
  `OwnEverything` while preserving `com.owneverything.desktop`, Keychain access
  groups, and `OwnEverything-Desktop-*` release asset filenames. Existing macOS
  installations updating via the in-app updater replace the app contents in
  place (keeping their existing `/Applications/OwnEverything Desktop.app` folder
  name until reinstalled from a DMG) and immediately display `OwnEverything` in
  macOS UI.

### Fixed

- **MCP tool catalog pre-warming and `agy` connect timeout reliability.**
  Pre-warms and caches workspace MCP full catalog and hybrid `tools/list`
  descriptors in parallel on connection/reconnect, aborts and clears pending
  fetches on disconnect or role change, isolates `oe_run_` agent run catalog
  versions from the shared cache, and applies a 3.8s `tools/list` deadline for
  `agy` sessions so slow remote workspaces stay under `agy`'s 5-second MCP
  connect cutoff.

## [0.10.2] - 2027-01-01

### Fixed

- **Release artifact download filter.** Filtered `actions/download-artifact@v4`
  in the release publish job to `pattern: desktop-*` so Docker BuildKit summary
  (`.dockerbuild`) artifacts are not downloaded or attached to GitHub Releases.

## [0.10.1] - 2026-12-31

### Fixed

- **macOS Tier 3 provisioning profile & updater signature verification.**
  Replaced `plutil -convert json` in the macOS release audit/signing scripts
  with a pure XML 1.0 plist parser so Apple Developer ID provisioning profiles
  containing `<date>` and `<data>` elements decode cleanly, fixed minisign
  public-key header verification (`Ed`) in `generate-latest-json.mjs` to match
  `tauri signer sign`, and bounded desktop test concurrency on release and CI
  runners.

## [0.10.0] - 2026-12-31

### Added

- **Signed macOS (Tier 3 Data Protection Keychain) & Windows desktop release
  pipeline, brand mark icon, and auto-updater.** Replaced the placeholder
  desktop app icon with the OwnEverything brand mark, wired inside-out Apple
  Developer ID signing, notarization, stapling, Mach-O dependency/minimum-OS
  auditing, and provisioning-profile embedding for Apple Silicon and Intel
  macOS DMGs, gated Microsoft Artifact Signing (Azure OIDC) for Windows NSIS
  installers, conditional Rust-only Tauri 2 auto-updates backed by
  cryptographically verified Ed25519 `.sig` manifests (`latest.json` +
  `SHA256SUMS`), and a packaged Windows CI smoke test. See
  [docs/desktop-release-signing.md](docs/desktop-release-signing.md).
- **Zero-deploy sandboxed Runtime UI Plugins.** Added owner-approved,
  sandboxed Runtime UI Plugin packages with revisioned publishing,
  action-bridged iframe execution, and local-first developer workflows. See
  [ADR 0107](docs/adr/0107-runtime-ui-plugins.md) and
  [docs/ui-plugins.md](docs/ui-plugins.md).
- **Desktop agent subthread MCP tools and Business mode ergonomics.** Added
  agent subthread delegation tools via MCP, improved Business data mode
  recovery flows, and exposed CRM/Capture modeling actions to Personal AI
  with direct AskAI-to-Thread launches. See
  [ADR 0106](docs/adr/0106-desktop-agent-subthread-tools-and-business-mode-ergonomics.md).
- **Move a local workspace to Cloud.** In Desktop, choose **Bring in a
  teammate** to copy the entire database to a new, unused workspace on a
  compatible Cloud installation. Approve the destination in your browser,
  pair Desktop, then [invite a teammate](docs/team-access.md) from Team &
  Access. The local copy stays on your computer. Changes to the two copies
  do not sync.
  - The workspace must have one owner and no other accounts. If you set
    your own email address, it must match your verified Cloud email.
    Desktop updates a generated local identity only in the copy it sends.
  - Studio media, publisher connections and saved publishing checkpoints
    prevent transfer. Keep these workspaces in Local Mode.
  - If pairing is interrupted after a confirmed import, choose **Finish
    Cloud pairing** to reconnect without uploading again. If Desktop
    cannot confirm the upload, choose **Check Cloud import** and inspect
    the destination before retrying. See [ADR 0104](docs/adr/0104-guided-desktop-workspace-imports.md).
- **Work across repositories in one Desktop thread.** Open a parent folder
  to discover repositories directly inside it, choose which repositories
  are writable and create a coordinated set of isolated Git worktrees.
  Desktop checks the selected paths and revisions before applying edits
  or running unattended tasks. See [ADR 0101](docs/adr/0101-desktop-multi-repo-environments-and-parent-folders.md).
- **Review and publish Studio content.** Attach immutable media to a draft
  and review the full visuals in Approvals Inbox. Publishing requires human
  approval of a frozen snapshot that excludes internal notes. Destinations
  default to dry runs. The publishing worker can resume interrupted work
  with Buffer or the signed webhook bridge. See [ADR 0103](docs/adr/0103-studio-media-publishing-and-approvals.md).
- **Store media locally or in S3-compatible storage.** The new
  `ObjectStoragePort` supports staged uploads and temporary previews.
  Desktop can upload artifacts from a paired device. Local object storage
  is included in backup and restore. See [ADR 0102](docs/adr/0102-object-storage-capability-port.md).

### Fixed

- **Persisted Desktop model catalogs and provider preview revalidation.**
  Persisted discovered provider model catalogs across restarts and quietly
  revalidated models on provider tab preview while preserving lazy startup
  CLI hygiene. See [ADR 0105](docs/adr/0105-desktop-model-discovery.md).
- **Windows desktop runtime and credential storage hardening.** Added
  per-key Windows Credential Manager storage with legacy vault migration,
  Windows Job Object sidecar process-tree cleanup, pipe-safe `pg_ctl`
  invocation, `LockFileEx` single-instance locking, and case-insensitive
  Windows runtime environment passthrough.

### Upgrade

- Back up the workspace and follow the [upgrade procedure](deploy/README.md#upgrade)
  for both the web and tools images. This version includes a
  [Studio database migration](modules/studio/drizzle/0001_careless_sentry.sql)
  and a [Runtime UI Plugins database migration](packages/core/drizzle/0034_runtime_ui_plugins.sql).
- For Studio media, configure `OWNEVERYTHING_LOCAL_STORAGE_DIR` or the
  `OWNEVERYTHING_S3_*` settings. See the [environment example](deploy/.env.example)
  for storage options and the optional `OWNEVERYTHING_STUDIO_ENCRYPTION_KEY`.

## [0.9.0] - 2026-12-22

### Added

- **Workspace approval policy and delegated trust (ADR 0095).** Added the
  two-list workspace approval policy (`extraChecks` and `trustGrants`),
  five governance categories, deterministic six-layer evaluation, durable
  execution authorizations, veto windows, reject-and-redraft flows, and
  ongoing trust grants with desktop alignment.
- **Desktop lazy compose, permission pill, and per-turn model/effort selection
  (ADR 0096).** Added durable `compose_drafts`, atomic `thread.createAndSend`,
  orthogonal `LocalApprovalMode` (`standard` | `accept-edits` | `full-access`),
  remembered non-`full-access` composer defaults, redesigned provider/model/effort
  picker, and cached live model discovery.
- **Desktop multi-repo workspace registry, subthreads, and GitHub App sync
  (ADR 0097).** Added workspace-scoped repository registry (`workspace_repositories`
  and `local_repository_checkouts`), 0-or-1 primary plus host-mediated reference
  repositories, immutable `environment_revision_id`, workspace-scoped folder
  grants, 1-level subthreads with optional Lead orchestration, and optional
  Workspace GitHub App integration.
- **Named workspace environments and project defaults (ADR 0098).** Added
  reusable named `workspace_environments` (built-in Business data only,
  auto-available single-repo environments, and saved custom profiles), inline
  environment picking, per-project default environments, and fail-closed
  automation environment grant evaluation.
- **Provider-native macOS CLI isolation, tiered Desktop secret storage, and
  explicit legacy Keychain recovery (ADR 0099).** Eliminated macOS
  `"Keychain Not Found"` modals and unsigned-build Login Keychain password
  prompts via provider-native CLI isolation (`agy`, `gemini`, `codex`, `claude`),
  lazy startup CLI discovery, 3-tier macOS secret storage (`0600` local file
  vault for dev/unsigned builds, versioned `com.owneverything.desktop.v2` OS
  Keychain for signed releases, and macOS Data Protection Keychain for entitled
  releases), anti-downgrade backend pinning, non-orphaning `local_installation_id`,
  and read-only legacy Keychain import.
- **Configurable 30-day sliding workspace browser sessions (ADR 0100).**
  Extended default workspace Better Auth sessions from 24 hours to a 30-day
  sliding window (`updateAge: 24h`) with fail-closed
  `OWNEVERYTHING_SESSION_TTL_SECONDS` (`900`–`7_776_000`) while keeping
  `cookieCache: { enabled: false }` for immediate Postgres-backed revocation.

### Fixed

- **Desktop quit-spin deadlock and bounded service shutdown.** Bounded
  PostgreSQL 17 and sidecar shutdown timeouts on macOS exit and improved
  reconnect/reload handling across paired workspaces.

## [0.8.2] - 2026-12-18

### Added

- **True Single-Rail Desktop shell (ADR 0093 / ADR 0094).** OwnEverything
  Desktop renders one unified `48px` rail (top `O` workspace switcher, `Threads`,
  `Home`, dynamically discovered built-in and custom workspace modules, host
  modules, and bottom `Settings`), hiding the embedded web `.app-rail` on
  `v0.8.2+` workspaces via `:root[data-oe-desktop-embed="1"]`.
- **System-browser OAuth 2.1 + PKCE with copyable link and hosted-console
  continuation.** Desktop pairing opens sign-in in the system default browser
  with **Open in browser**, **Copy sign-in link**, **Retry sign-in**, and
  manual token fallback, while `/api/mcp/oauth/authorize` preserves OAuth
  continuation across hosted-console sign-in via a signed `oe_oauth_return_to`
  cookie.
- **Consent-gated, Login-CSRF-proof Desktop WebView session handoff.** Added
  loopback-only OAuth scope `desktop_session` (advertised in
  `/.well-known/oauth-authorization-server` and negotiated cleanly with legacy
  servers), challenge-verifier bound single-use session handoff at
  `/api/auth/desktop/handoff` + `/api/auth/desktop/exchange`, and
  `GET /api/auth/desktop/apps` for live member module discovery.

### Security

- **Per-pairing isolated Desktop WebView profiles.** Each pairing rotates a
  CSPRNG `session_id` mapped to an isolated `profile_identifier` (requiring
  macOS 14+ `WKWebsiteDataStore(forIdentifier:)`, plus per-pairing
  `data_directory` on Windows and Linux) and clears browsing data on unpair or
  re-pair so browser sessions never leak across accounts.
- **Stateless HMAC-bound OAuth authorization code scopes & clickjacking
  headers.** Consented scopes survive multi-worker token exchange without a
  database migration, and OAuth consent pages return `X-Frame-Options: DENY`,
  `Content-Security-Policy: ... frame-ancestors 'none'`, and
  `Referrer-Policy: same-origin`.

## [0.8.1] - 2026-12-18

### Added

- **RFC 5322 `From` display names for Capture DOI and Broadcasts.** Resend
  outbound email formatting now supports optional sender display names in
  Capture confirmation emails (`defaultConfirmationFromName`) and Broadcasts
  campaigns (`defaultFromName` / per-campaign `fromName`).
- **Broadcasts Senders management UI.** Added a `Senders` tab under Broadcasts
  so workspace owners can register dedicated-subdomain bulk senders, trigger
  SPF/DKIM/DMARC/MX DNS preflight checks, and inspect per-record verification
  status directly in the browser.

### Fixed

- **Resend `send.<domain>` DNS preflight verification.** Extended DNS preflight
  to support Resend's standard custom MAIL FROM layout (`send.<domain>` SPF and
  MX records with default `resend` DKIM selector) while continuing to reject
  permissive `+all` SPF policies, missing MAIL FROM MX records, and transient
  apex DNS failures.
- **Fail-fast unverified Broadcasts sender guard.** `broadcasts.campaign.send`,
  `schedule`, and `resume` now reject with `CONFLICT` when no registered and
  DNS-verified `broadcast_bulk` sender exists for the campaign's sending
  address, instead of transitioning the campaign to `sent` with `sentCount: 0`.
- **Desktop sidecar test reliability and parallel PR CI.** Eliminated non-atomic
  state-file and lease-renewal races in the Phase 4 desktop sidecar test and
  parallelized PR CI jobs across dedicated runners.

## [0.8.0] - 2026-12-18

### Added

- **Desktop Multi-Thread Business Operating Cockpit** (ADRs 0090, 0091, 0092).
  Evolved `apps/desktop` into a persistent multi-thread cockpit backed by a
  supervised Node sidecar (`node:sqlite` worker store, generation-fenced IPC,
  bundled Node 24 + Postgres 17, login-shell `PATH` discovery, and
  `AppManifest::commands` IPC lockdown).
  - Unified `WorkspaceConnection` across Local Mode and Paired Cloud workspaces
    with principal-swap isolation and OS Keychain credential storage.
  - Single-workspace loopback `SemanticMcpGateway` enforcing ADR 0077 canonical
    action classification, pre-dispatch `ExecutionPolicy`, hard blocks on
    human-only approval and admin mutations, write-ahead retry-key intent
    logging, and boot-time receipt reconciliation.
  - Multi-provider drivers for local CLI subscriptions (`CodexDriver`,
    `GeminiAcpDriver`, `ClaudeCodeDriver`) and bring-your-own-key APIs
    (`ByokApiDriver`), with FTS5 search (`Cmd+K`), scratch attachments, inline
    approvals (`resolve_approval` with `expectedVersion`), typed record chips,
    attention inbox, and provider usage telemetry.
  - Thread-backed paired automations and agent runs (`AutomationsView`, tray
    lifecycle, notification policy, checkpoint lease safety) plus opt-in code
    environment capabilities (managed git worktrees, `GitInspector`,
    conditional `CodePanel`, environment escalation).
- **`workspace.member.whoami` read action.** Returns the acting member's ID,
  live workspace role, organization ID, and Personal AI token ID for signed-in
  browser sessions and Personal AI Connections (`agentInvocable: false`,
  `personalAiCallable: true`).
- **Opt-in MCP action risk metadata and catalog version header.** `POST /api/mcp`
  supports `?tools=all&meta=1` returning `_meta["owneverything/catalogVersion"]`
  and per-tool `_meta["owneverything/action"]` (`canonicalName`, `riskTier`,
  `mutation`, `destructive`, `external`) alongside the
  `X-OwnEverything-Catalog-Version` response header.
- **Paired lease renewal actions.** Added `automations.schedule.renewPairedLease`
  and `agents.paired.renewRunLease` so long-running paired desktop executions
  can renew active leases safely.

## [0.7.4] - 2026-12-17

### Fixed

- **Capture double opt-in via workspace Resend credentials.** Add an optional
  encrypted `emailApiKey` field on Capture, add a zero-dependency Resend
  transactional adapter (`POST /emails`) for `EmailDispatchPort`, fall back to
  Broadcasts' Resend API key when Broadcasts is enabled and Capture's own key is
  blank (preserving existing `EmailOutboundPort` / `OWNEVERYTHING_EMAIL_API_KEY`
  routing otherwise), and idempotently register Capture's owner-configured
  `defaultConfirmationFrom` as an active `transactional` sender in
  `email_senders` under the existing dedicated-secondary-domain guard.

## [0.7.3] - 2026-12-16

### Fixed

- **AgentMail inbound webhook parsing (Inbox and Support).** Accept `from_` as
  either a string or a string array (matching live AgentMail `message.received`
  webhooks), accept explicit `null` values on optional fields across AgentMail,
  Resend, and Cloudflare payloads, fall back past blank `from`/`text` strings
  to `from_`/`preview`, deduplicate and cap merged recipient lists at 100
  entries, and support Resend `received_for` as a fallback inbox and routing
  address.
- **Sanitized email webhook logging.** Emit best-effort structured JSON logs
  (HTTP status, outcome, allowlisted event type, per-consumer outcomes, and Zod
  field paths/codes only—never secrets or message content) for Inbox, Workspace
  Email Connection, Outbound, and Support webhook deliveries.

## [0.7.2] - 2026-12-15

### Added

- **Workspace email connections** (ADR 0089). An owner connects a mail
  provider account once (AgentMail first). The key is checked with the
  provider and sealed in the new `workspace_email_connections` table, the
  server discovers the account's inboxes and domains, and Outbound and Inbox
  mailboxes link to the connection instead of each storing a copy of the key.
  New `workspace.email.connection.*` actions (owner only, not callable by
  agents or Personal AI Connections) and the experimental
  `email.connection.agentmail` port.
- **One provider webhook, registered for you.** With a public
  `OWNEVERYTHING_PUBLIC_URL` the server registers a single webhook at the
  provider and stores its signing secret sealed.
  `POST /webhooks/email/agentmail/:connectionId` verifies each delivery over
  the exact bytes and sends bounces and complaints to Outbound's feedback
  intake and received mail to the linked Inbox mailbox, which stops the
  Outbound sequence a reply answers. A manual path remains for keys that may
  not manage webhooks.
- **Inline email setup card.** Outbound → Mailboxes and Inbox → Connections
  show one card: connect, choose a discovered inbox, tick what it is used for,
  set up. Status pills report what was observed (provider connected, webhook
  registered or active, DNS verified). Modules and customer plugins offer uses
  through the new `WebModule.emailCapabilities` extension point and render the
  card from `ModulePageProps.EmailSetup`.

### Changed

- `outbound.mailbox.register`, `outbound.mailbox.update` and
  `inbox.mailbox.configureWebhook` accept `emailConnectionId`. A linked
  mailbox stores no key or signing secret of its own and stops sending when
  its connection is disconnected.
- `outbound.webhook.ingest` accepts the connection and provider inbox an event
  arrived for, and then applies feedback only to deliveries that recorded
  both when they were sent. `inbox.message.received` carries the same two
  values for a linked mailbox, so a bounce notice received as mail is scoped
  the same way.
- A delivery prepared for a mailbox is refused, not sent, when the mailbox has
  since been linked to a different connection or provider inbox.
- `dispatchOutboundEmail` accepts `senderAddress`, the address sending policy
  judges when `message.from` is a provider's own inbox ID.
- `prepareOutsideTx` also receives the caller's `actor`.
- `migrate-org` re-encrypts the secrets of `workspace_email_connections`.
- **Personal AI draft revisions (`workspace.approval.edit`).** Personal AI
  Connections may now revise content fields (`subject`/`body`) on their own
  user's pending external-send drafts while remaining strictly blocked from
  changing routing addresses, target IDs, another user's drafts, or approving
  external sends.

Existing webhook routes (`/webhooks/email/outbound`,
`/api/inbox/email/:provider/:mailboxId`, `/api/support/email/agentmail`), app
settings and mailbox rows are unchanged. Migrations: core `0027`, Outbound
`0001`, Inbox `0003`, each adding only a table, nullable columns or an index.

## [0.7.1] - 2026-12-15

### Added

- **Dedicated secondary outreach root domains (`outbound_1to1`)**. Workspace
  senders on the `outbound_1to1` lane can now opt into
  `dedicatedSecondaryDomain` for standalone outreach root domains while
  enforcing strict Public Suffix List isolation from primary and transactional
  domains.
- **AgentMail / SES DNS preflight**. Added provider-scoped custom `MAIL FROM`
  (`mail.<domain>`) SPF + MX validation and default `agentmail` DKIM selector
  checking for `agentmail` senders.

### Changed

- **Outbound mailbox setup UX**. Replaced the raw core sender UUID input with a
  sender selector dropdown, inline sender registration, one-click DNS
  verification, and a copyable outbound delivery webhook URL.

## [0.7.0] - 2026-12-15

### Added

- **Hosting-console sign-in and billing link** (ADR 0088). Optional
  `OWNEVERYTHING_CLOUD_CONSOLE_URL` adds "Cloud Billing & Plan" links for
  workspace owners. Optional `OWNEVERYTHING_CLOUD_CONSOLE_SSO=1` lets that
  console sign its owner in with a short-lived, single-use token
  (`POST /api/auth/console/sign-in`), creating the first owner without a
  password on an unclaimed workspace. Owners can add a local password later
  from the account menu. Both are unset, and inert, on self-hosted
  installations.

### Changed

- `pnpm auth reset-password` creates a local credential for a member who has
  none, instead of failing. This applies to every installation, including
  company-SSO members in `both` mode.

## [0.6.0] - 2026-12-13

### Added

- **Declarative Custom Modules** (ADR 0081). Owners create typed custom apps
  (`workspace.customModule.*` and `workspace.customModule.record.*`) with
  custom fields, status columns, agent actions, playbooks, and schema evolution
  that preserves untouched legacy record values on edit and re-syncs record
  `status` when `statusField` changes.
- **Invoicing and Billing module** (ADR 0085, ADR 0087). Sequential invoices
  with integer minor-unit line items (supporting 0-, 2-, and 3-decimal
  currencies), hosted Stripe payment links with deterministic idempotency keys
  and lifecycle deactivation, link-gated invoice emails, signed Stripe webhook
  settlement, and durable `billing_unapplied_payments` reconciliation surfaced
  in the Billing UI.
- **Broadcasts, Outbound Sequences, Capture Forms, and Content Studio**
  (ADR 0086, GROW-1 through GROW-8). Delivery safety and two-transaction email
  chokepoint with send barriers and signed suppression reconciliation
  (ADR 0084); isolated durable live suppression mirroring to the Control Plane
  buffer (ADR 0087, `workspace_suppression_mirrors`); public form capture with
  double opt-in and UTM attribution; Gmail idle/push sync and outbound
  sequences with pacing and reply-stop; bulk broadcast transport, multi-segment
  targeting, `/p/u/:token` one-click unsubscribe, and bounce circuit breaker;
  and Light Content Studio with editorial calendar and memory grounding.
- **Event-driven outbox, zero-idle-query workers, and unified scheduler**
  (ADR 0082). Opt-in event-driven outbox and worker wake modes eliminate idle
  database polling; DST-safe IANA cron scheduling, silent-tick gatekeepers, and
  resumable approval checkpoints.
- **Desktop cockpit and Local-to-Cloud migration.** Tauri v2 Paired Mode
  cockpit, embedded Postgres 17 Local Mode, `pg_upgrade`, and transactional
  `migrate-org` secret re-encryption with cloud-sandbox `ScriptRunner`.
- **Hybrid MCP progressive disclosure and safe app defaults** (ADR 0077).
  Hybrid tool discovery for Personal AI Connections, approval-gated app
  enablement over MCP, and provider-neutral Inbox email adapters with alias
  routing rules.
- **Support email channel** (ADR 0080). A customer's email opens a ticket or
  joins the one it answers, and members and agents reply from the ticket's new
  conversation view. Sends are queued, rechecked and recorded as ADR 0036
  requires, an agent's send waits in the Approvals Inbox, and a workspace owner
  turns the channel on from Support's app settings with no environment variable.
  Adds the experimental `email.outbound` port with an optional AgentMail
  adapter, `verifyStandardWebhook` in `@owneverything/core`, the
  `support:send` and `support:manage` permissions (add them to a customer role
  map), Support migration `0003`, and `approvalSummary` so an action can
  describe a held request to its reviewer.
  See [Support](docs/support.md#email-channel-adr-0080).
- Ops alerts become Projects tasks, and owners connect a monitoring tool without server access (ADR 0079): a source names a project and a severity for automatic tasks, `ops.alert.linkTask` creates or links a task by hand, `ops.source.create` and `ops.source.rotateSecret` return a signing secret once and store it encrypted, and an alert is recorded even when Projects or Support is disabled. The new output fields have defaults, so a plugin that overrides an Ops action and returns the earlier shape still validates. See [Ops](docs/ops.md).
- `POST /api/internal/tick`, the scale-to-zero replacement for a polling
  worker (ADR 0063). A scheduler signs each request with
  `OWNEVERYTHING_TICK_SECRET`; one tick runs due scheduled jobs, delivers the
  outbox and runs each enabled app's worker loop until nothing is left or its
  time budget is spent. Repeated and concurrent ticks do nothing twice. The
  endpoint answers 503 until the secret is set. See
  [hosting](docs/hosting.md#scale-to-zero-post-apiinternaltick).
- `POST /api/slack/interactions` for Slack approval cards (ADR 0063).
  **Approve** and **Reject** resolve the approval as the workspace member who
  linked the clicking Slack account, with that member's current permissions
  and the approval version the card was posted for, and replace the card with
  the outcome. `slackApprovalCard` in `@owneverything/host/server` builds the
  card. Composition roots
  can register Slack message shortcut handlers on the same endpoint. See
  [approvals](docs/approvals.md).
- `resolveLinkedMember`, `signTimestampedHmac` and `verifyTimestampedHmac` in
  `@owneverything/core`.
- Slack approval cards are now posted (ADR 0063): a pending approval is queued for the `notifications.delivery` port and a worker loop resolves outbound credentials from an active OAuth-backed Slack connection (`OAuthBrokerPort`) or an optional manually configured `botToken` on a local workspace connection, posting to a shared approval channel and/or linked approvers; an unconfirmed post is recorded as uncertain and never retried. **Approvals → Slack** lets an owner configure the Slack connection and shared approval channel, and `POST /api/slack/events` now needs only `OWNEVERYTHING_SLACK_SIGNING_SECRET` (the team, app and bot user IDs are optional restrictions). See [approvals](docs/approvals.md#what-posts-the-card).
- **Ask your AI** (ADR 0074). Where a member creates something their AI
  client can also create, the app now leads with a request field and **Copy
  prompt**: in full under an empty list, and as one line above a short create
  form. It is in Automations, CRM (companies, contacts, deals), Projects
  (projects and tasks), Support (tickets and canned replies), Documents
  (pages), Memory (entries) and Calendar (events). The block calls no model;
  it copies a prompt for the member's own client and says whether one is
  connected. `AskAi` and `AskAiProvider` are in `@owneverything/ui`.
- **MCP prompts** (ADR 0074). On a Personal AI Connection the server offers
  the same prompts, which a client lists as commands, each with one optional
  `request` argument: `automations.createAutomation`,
  `calendar.scheduleEvents`, `crm.addRecords`, `documents.writePage`,
  `memory.addEntries`, `memory.interview`, `projects.addTasks`,
  `projects.planProject`, `support.createTickets` and
  `support.writeCannedReplies`. A plugin registers its own through the
  optional `prompts` registry of the install context; `agentPrompt`,
  `AgentPromptRegistry` and `agentPromptsFor` are in `@owneverything/core`,
  and `@owneverything/core/prompts` is the entry a browser can import too.
  See [MCP](docs/mcp.md#prompts).
- **A member's AI client publishes automations** (ADR 0075), one rule at a
  time, with the member's permissions: `automations.event.list`,
  `automations.action.search`, `automations.automation.list`,
  `automations.automation.create`, `automations.automation.update` and
  `automations.automation.delete`. The member is notified in the app, and the
  notification opens the rule. Autonomous Agents still cannot publish. See
  [automations](docs/automations.md#build-one-with-your-ai).

- **Tools presented for a model** (ADR 0076). A read action can declare an
  `agent` presentation: `defaults` an AI caller gets when it leaves a field
  out, a `present` function that returns a concise result unless the caller
  passes `detail: "detailed"`, and the `output` schema of that result, which
  the tool declares as `outputSchema` and returns as structured content. The
  action's contract for the browser, the CLI and plugins does not change.
  `AgentPresentation` and `AgentDetail` are in `@owneverything/core`.
- `support.ticket.search`: tickets by the list's filters, most recently
  changed first, 20 by default, with the assignee's and company's names, the
  SLA state, the `total` that match and `nextOffset`. See
  [support](docs/support.md).
- `pnpm test:mcp-surface` checks what an AI client receives against budgets:
  the tool list, the instructions, each prompt, and what every read returns by
  default on the populated preview. See [MCP](docs/mcp.md#checking-the-surface).
- A curated **Instantly** integration pack for cold outbound email: read
  campaigns, analytics and leads; add, update or remove a lead after approval;
  and show replies, interest, bounces and unsubscribes on the CRM contact the
  lead was added from. It is built from Instantly's published API reference
  and tested against fixtures, not a live account. See
  [open integration packs](docs/remote-plugins.md#instantly).
- `updateLink.whenStatusIn` in an integration pack's webhook events: the link
  is updated only while its current status is one of those listed, so a weaker
  event cannot overwrite a stronger status.

### Changed

- Over MCP, `crm.deal.search` returns 20 concise rows by default in place of
  50 full ones, and takes `detail` (ADR 0076). On the populated preview the
  default result goes from about 36,000 characters to 6,000. Pass `limit` and
  `detail: "detailed"` for what it returned before. Through `/api/actions` it
  is unchanged.
- `support.ticket.list` and `crm.deal.list` are no longer offered through a
  Personal AI Connection, which finds tickets with `support.ticket.search`
  (about 7,000 characters by default on the preview, where the list returned
  85,000) and deals with `crm.deal.search` (ADR 0076). The browser, agent
  credentials and their contracts are unchanged.
- The MCP server's instructions are generated for the caller: its apps, the
  tools to start with, and how reading and changing work (ADR 0076).
  `memory.entry.search`, `projects.task.search`, `documents.document.search`
  and `workspace.member.list` ask a client that defers tool definitions to
  keep them loaded.
- Over MCP, input that fails validation now names each rejected field and
  what is wrong with it, in place of `INVALID_INPUT: Check the submitted
  fields` (ADR 0074). A client that matched that sentence should match the
  `INVALID_INPUT:` prefix.
- MCP tool schemas no longer carry a `pattern` that restates a `format`, or
  safe-integer bounds (ADR 0074). On a default installation the tool list is
  about a fifth smaller. Validation is unchanged.
- `automations.catalog`, `automations.configuration.get` and
  `automations.configuration.preview` are no longer offered through a Personal
  AI Connection (ADR 0075). The catalog of a default installation is about
  186,000 characters, more than a client can read; `automations.event.list`,
  `automations.action.search` and `automations.automation.list` replace them
  there. The browser and their contracts are unchanged.
- Team approvals (ADR 0063). Editors whose role map grants `approval:read` and
  `approval:manage` can review, edit and resolve the Approvals Inbox beside
  owners, in the web app, through a Personal AI Connection and from Slack.
  They can approve only actions whose own permission their role holds. The
  reference role map still grants approval access to owners only; set
  `OWNEVERYTHING_TEAM_APPROVALS=1` to include editors. Viewers are refused
  whatever a role map grants. The Approvals screen no longer says approvals
  are for owners; a member without access is told their role does not include
  it.
- An automation that calls an approve-by-default external tool of an
  integration pack no longer runs the call on its own (ADR 0078). Each
  matching event puts a request in the Approvals Inbox, named
  `automation:<rule id>`, and the call runs after a person approves it, as for
  an Autonomous Agent or a Personal AI Connection. Until now a rule called
  such a tool with no review. A member invoking the tool by hand is unchanged.
  A rule already published against such a tool starts waiting for approval;
  an owner who wants it unattended sets the tool to run automatically on the
  installed pack. A request can be approved only while its rule is still
  published, enabled and unchanged and its responsible member still has
  access; otherwise approval is refused and the request waits to be rejected.
  See [approvals](docs/approvals.md).

### Fixed

- The starter recipes of the Cal.com, Documenso, Formbricks and Listmonk packs
  opened as blank drafts, because they were written with keys the Automations
  app does not read. They now pre-fill the event, the action and its inputs.
  The Cal.com pack also dropped the cancellation of a booking it had already
  seen as a duplicate delivery. The four packs are version 1.0.1; a workspace
  that installed one is offered the update in the catalog. The tests in
  `packages/contracts` now run under `pnpm test`.

## [0.5.1] - 2026-12-09

### Changed

- Every built-in app uses the workspace frame (ADR 0073). Support, Messaging,
  Calendar, Inbox, GitHub, Ops, Reports, Automations, Remote Plugins, Agents
  and Memory, and the host's App Catalog, Approvals, Notifications, Audit and
  Team, put their views in the context sidebar, with one view header, an
  optional toolbar and a list, table, board or reading column below, as
  Projects, Documents and CRM already did. A record's own page shows its title
  as the page heading and links back to its app from the sidebar. Each module
  and host screen owns its stylesheet and imports it from its web entry; the
  host stylesheet holds only tokens, element defaults, the shell, the frames
  and the shared components, and the `legacy` cascade layer is gone. Shared
  components replace what apps drew for themselves: notices, badges, stat
  tiles, list tables, reading views, record properties, linked-record rows
  and form fields. Visible labels are sentence case, including the
  configuration field labels of built-in apps (`Escalation webhook URL`,
  `Slack bot token`), and several controls have new names, so automation
  that finds controls by their text may need the new wording: the rail's first
  entry is Home, the Home tab for notifications is Notifications, a record
  panel is named by its kind of record (`Task`, `Ticket`, `Deal`) and so are
  its Reload and Save buttons (`Reload ticket`, `Save ticket`), labels no
  longer say "(optional)", Refresh is a labelled button in every app, and
  Projects says task and subtask throughout, including its embeds (`Projects
  tasks`) and its report (`Tasks`; the report ID stays `issues`). A module
  command's single-key shortcut runs on its own app's pages and on Home; on
  another app's page the key is that app's, and the command stays in the
  palette. In Messaging, Cmd/Ctrl+K opens the workspace search as it does
  everywhere else, and the conversation switcher moves to Alt+K.

### Fixed

- Agents budget inputs and monthly budget cap auto-pause notifications display
  dollar amounts instead of raw `microUSD` integers.
- Saving a deal from the CRM side panel no longer clears its owner. The Owner
  field fell back to "Unassigned" once the member list loaded.
- Unlinking a task or ticket from a GitHub item works. The request carried
  fields the action does not accept and was always refused.
- Pressing `C` in the CRM opens a new deal only. It also started a new task in
  Projects.
- The day shown for a timestamp follows the viewer's time zone in Memory,
  Inbox and Documents. It was the UTC day.
- Escape in a picker inside a dialog closes the picker, not the dialog with
  it.
- The narrower gutter and sidebar for small screens apply. They were declared
  inside a cascade layer and lost to the unlayered tokens.
- Selects, date, time and search fields are as tall as the text fields and
  buttons beside them in Chromium and WebKit, and a select inside a form keeps
  its chevron.
- In Support, Enter on a focused button or tab presses it while a ticket row
  is marked with `j`/`k`. It opened the marked ticket instead.
- A report whose app is disabled says which app to enable. It said the
  member's role could not read that app.

### Added

- `@owneverything/core/web` adds `formatDateTime` for a moment in the viewer's
  time zone, and `formatDay` accepts a `Date` for the day a moment falls on.
  `Combobox` in `@owneverything/ui` gains `onQueryChange` for lists the server
  searches. `@owneverything/testing/css` lets a Node test import a web entry
  that imports stylesheets (`node --import @owneverything/testing/css`). All
  are additive.
- A record view can report that its record cannot be shown with
  `onUnavailable()`, and the host then leaves out the sections other modules
  add under it. `ActionClient.execute` rejects with an error whose `status` is
  the HTTP status of the server's answer; `isUnavailable(cause)` in
  `@owneverything/core/web` is true for a missing record (404) or a refused
  read (403), and `errorText(cause)` gives the sentence to show for a failure.
  All are additive.

## [0.5.0] - 2026-12-08

### Changed

- The workspace has one design system (ADR 0071, `docs/design-system.md`).
  The host stylesheet is split into tokens, element defaults and a `system`
  layer for the shell, the two page frames and shared components, so shared
  rules no longer depend on selector specificity. The shell is fixed to the
  viewport with one slim top bar (breadcrumb, search, account), search opens
  as a centred command palette, controls share one height, radius and focus
  ring, tables use sentence-case headers and 36px rows, and record side panels
  are wider. Projects, Documents
  and CRM use the shared workspace frame: a title row with one primary action,
  a toolbar of layout switch, search and quiet filters, a full-bleed list, table
  or board, and a status bar. Task, deal and company records show properties as
  a quiet label/value list. `@owneverything/ui` adds an `Avatar` primitive and
  moves editor styles to `editor/editor.css`. Onboarding template settings move
  from above every project to the bottom of the project portfolio, and Home
  drops the Applications menu and shortcut chips that duplicated the app rail.
- The web shell has one control hierarchy. Primary actions use the accent
  colour, Cancel/Close/Refresh are quiet, and destructive actions are marked
  as danger; all buttons and inputs show hover, pressed and disabled feedback.
  List rows open their record from anywhere on the row, record panels keep the
  save row in view, sign out moves into an account menu, and disabling a
  built-in app asks for confirmation. `@owneverything/core/web` adds
  `formatDay` and an optional `tone: "danger"` on `ConfirmationRequest`; both
  are additive.

### Fixed

- The sign-in, first-owner setup and invitation forms declare `method="post"`,
  so a submit before the page hydrates can no longer place the password in the
  URL.
- Plugin API 0.4.20 makes configurable task and ticket workflows additive again
  (ADR 0059). ADRs 0046 and 0053 had widened `status` from its fixed enum to
  any workflow key, which the upgrade guard rightly reported as breaking
  against host 0.1.0. `status` on Projects tasks and Support tickets is again
  the original enum (with the task default `todo`) and now reports a
  compatibility family; the configured status travels as `statusKey`, with
  `statusCategory` beside it. Writers that send `statusKey` send its family as
  `status`; a family alone resolves to a workflow status. Task updates that
  omit `status` move the task into the `todo` family, as in 0.1.0, so send the
  current `status` and `statusKey` to keep it. Search, saved views, bulk edits
  and ticket lists filter on `status` (family) or `statusKey` (exact). Saved
  task views that stored a key in `status` migrate it to `statusKey`; run
  `pnpm crm migrate`.

### Added

- Plugin API 0.4.23 adds brief drafting (ADR 0056): a second managed Agents
  workflow drafts an implementation proposal from a published Memory brief
  through a bound `brief-drafter:<name>` identity, with reserved budget, a
  bounded brief-only context, one provider request and no automatic retry. It
  opens an overview request and one task-proposal request per task in
  Customize for the brief's reviewer to apply. The Anthropic and OpenAI
  adapters gain the optional `proposeImplementation` operation; Customize's
  `customize.agent.open` gains an optional `title`. Run `pnpm crm migrate` for
  the new Agents migration.

- Plugin API 0.4.24 adds workspace-registered agent identities (ADR 0058):
  owner actions `workspace.agent.register`, `.update`, `.enable`, `.disable`,
  `.reassign`, `.setGrants`, `.list` and `.get`, the metadata-only
  `workspace.agent.changed` event, explicit project (read or propose),
  channel (read), document space (read) and brief grants, and a Registered
  agents tab on the Agents page with a grants editor and ADR 0039 credentials
  whose secret is shown once. A registered identity needs a responsible owner
  or editor; demotion or offboarding stops it until another owner reassigns
  it. Core exports `requireAgentBriefAccess` and `agentMayBeNamedOnBriefs`,
  and `requireManagedAgentGrant` accepts `"propose"`. Run `pnpm crm migrate`
  for the new core migration.
- Plugin API 0.4.25 adds source approval and release records (ADR 0057): an
  optional core `source` plugin records candidates, owner approvals bound to
  the exact revision, `main` and installation manifest checksum, serialized
  publication requests and releases; a host source worker (`pnpm source sync`
  and `pnpm source worker`) observes the repository and manifest, reviews
  candidates with capped text diffs and fast-forwards `main` after rechecking
  the requester's live grant and the approval; a read-only Source page with
  owner approve, withdraw and publish controls; `pnpm source candidate
  --request` and agent registration with an explicit `source:propose` grant;
  `source-records.json` in exports. Publication moves source and does not
  deploy. Run `pnpm installation migrate` for the new core migration.

- Plugin API 0.4.18 adds Support desk policies (ADR 0053): per-queue ticket
  workflows with status categories and required mappings for removed statuses,
  business-hour SLA targets with stored due times, pause while pending and a
  once-a-minute `support.sla.breached` sweep, fixed and round-robin assignment
  rules, author-edited canned replies with placeholders (also saved as Inbox
  reply drafts), reversible merging, related tickets, a queue dashboard, My
  tickets and keyboard shortcuts. Core gains the scheduled-jobs extension point
  that runs beside the outbox worker. Run `pnpm crm migrate` for the new Support
  migration.
- Plugin API 0.4.19 adds unified in-app notifications (ADR 0054): a core store
  and `workspace.notification.*` actions to create (service-only
  `notification:create`), resolve, list, count, acknowledge one or all, and set
  a personal quiet setting; one Home Inbox and Notifications page with filters,
  keyboard shortcuts and bulk acknowledgement; and an optional
  `WebModule.badge` rail count. Messaging mentions and direct messages,
  Documents comment mentions, Support assignments and SLA breaches, Customize
  agent proposals and Ops critical alerts produce notifications alongside
  their existing views, and a once-a-minute scheduled job delivers Calendar
  reminders through the service-only `calendar:remind`. In-app only. Run the
  new core migration and grant `notification:read` to every role.
- Plugin API 0.4.26 adds the audit surface (ADR 0060): people-only
  `workspace.audit.list`, `.events` and `.forRecord` reads over action
  receipts, refused and failed mutation attempts (a new `action_failures`
  table) and outbox events, returning action names, actors, times, outcomes,
  retry key hash prefixes and touched record references, never inputs, results
  or payloads. Actions can declare `touches` (or call `touchRecord`) to store
  record references on their receipt; Projects, Support, CRM, Documents,
  Messaging, Customize, Ops and Calendar mutations do. A `workspace.audit`
  configuration sets optional retention windows, applied by an hourly scheduled
  job in bounded batches (the default keeps everything). The host adds an Audit
  page and an Activity record section. Run the new core migration, grant
  `audit:read` to owners and `record-activity:read` to every role.

- OpenTelemetry export can authenticate to a Cloud Run collector:
  `OWNEVERYTHING_OTEL_AUTH=google-id-token` with `OWNEVERYTHING_OTEL_AUDIENCE`
  sends a metadata-server identity token with every export, cached until
  shortly before expiry, renewed after a 401 and never logged. The Pulumi
  program's `telemetry` feature now sets the variables the application reads
  (`OWNEVERYTHING_OTEL_ENDPOINT`, `_AUTH`, `_AUDIENCE`, `_SERVICE_NAME`,
  `_ENVIRONMENT`, `_SAMPLING_RATIO` and `OWNEVERYTHING_INSTALLATION_ID`, with
  new `telemetry.environment` and `telemetry.samplingRatio` inputs) instead of
  `OTEL_EXPORTER_OTLP_ENDPOINT`, and with telemetry on routes the web
  process's and workers' egress through the private subnetwork (`ALL_TRAFFIC`)
  with a Cloud NAT gateway (`telemetry.cloudNat`, default true) so the
  internal-ingress collector admits them. The subnetwork needs Private Google
  Access. Stacks without telemetry are unchanged. Mock-tested only.

- The Pulumi program (ADR 0037) gains three optional features, off by default
  and unexercised against a real project: `sandbox`, the Cloud Run job for
  remote plugins with an identity holding no permissions, an isolated
  HTTPS-only egress network and a run-and-cancel grant for the worker on that
  job only, plus a `remote-plugins` worker profile (ADR 0044); `forge`, a
  Forgejo instance on Compute Engine with daily disk snapshots, served only
  over HTTPS for a required domain (ADR 0048); and `telemetry`, an
  internal-ingress OpenTelemetry collector and a ClickHouse store on the
  private network (ADR 0042). All feature images must be pinned by digest.
  Stacks without these inputs are unchanged.
- Plugin API 0.4.21 adds CRM pipelines, activities and forecasting (ADR 0047):
  a `crm.pipeline` configuration with preview, mapped publication and revert;
  deal owners, close dates, probability overrides, sources, lost reasons and
  contact roles; per-currency board totals and a weighted forecast; personal
  saved deal views; company and contact profiles, duplicate checks and contact
  merge; notes, calls, meetings and reminders; record links and a
  permission-filtered timeline; and tickets or tasks created from a deal. Run
  the new CRM migration and grant `activity:read`/`activity:write`.

- CRM views for ADR 0047: a drag-and-drop pipeline board with per-currency
  totals and stale-move rollback, a filtered deal list with saved views, a
  forecast view, owner pipeline settings, record panels with Overview,
  Activity and Related tabs, tasks and tickets created from a deal, duplicate
  confirmation on create, `j`/`k`/`Enter`/`c`/`?` shortcuts, and CRM next
  steps on Home. `WebModule.home` gains an optional `order`.

- Plugin API 0.4.6 adds the experimental `memory.outbound` port and human-approved
  Memory replies to captured Slack threads (ADR 0041): save-then-approve exact
  text, a leased `pnpm memory-worker` (Compose `memory` profile), a Slack
  `chat.postMessage` adapter configured with `OWNEVERYTHING_SLACK_BOT_TOKEN`
  (`chat:write`), and explicit reconciliation of uncertain posts. Run the new
  Memory migration and grant `memory:reply` to human roles.

- Plugin API 0.4.7 adds an optional Ops module (ADR 0042): a signed, versioned
  generic alert webhook, alerts deduplicated by fingerprint per source,
  resolution tracking, and automatic or manual Support tickets with generic
  subjects through public actions. Includes the Ops page, alert record panel,
  Home count, the overridable `ops.policy.ticket` decision, the service-only
  `ops:ingest` permission and the experimental `ops.telemetry-store` port
  definition. Vendor mappings and raw telemetry storage remain future work.
  Run the new Ops migration.

- Typed automations as configuration (ADR 0043, plugin API 0.4.8). The optional
  Automations module publishes revisions of event-to-action rules: one typed
  event, AND-only field conditions and one public action with mapped input. Rules
  run from the outbox worker with the responsible member's current permissions,
  deterministic retry keys and recorded runs; preview, revert and upgrade
  preflight validate every reference. The user actor gains an optional
  `automation` marker so receipts name the rule and its effects never chain.

- Plugin API 0.4.9: Messaging authors can edit and delete their own messages
  with expected versions and retry keys, and members can add one reaction per
  emoji (ADR 0045). Deletion leaves a tombstone so threads keep their context.
  Run the new Messaging migration.
- A denser Messages surface: grouped consecutive messages, a New divider at the
  stored read position, mention highlighting, hover/tap message actions, project
  channel sections, a catch-up list, conversation keyboard navigation and a
  shortcuts panel.

- Plugin API 0.4.10 adds remote plugins (ADR 0044): a versioned
  `RemotePluginManifest`/`RemoteRunRequest`/`RemoteRunResult` protocol, the
  optional `@owneverything/mod-remote-plugins` module with reviewed manifests,
  durable runs and a Remote Plugins page, run-scoped `oe_run_` credentials on
  `POST /api/mcp` limited by the new `Principal.allowedActions`, the
  experimental `remote-plugins.runtime` port with a local subprocess adapter
  for development (not isolated), and `pnpm remote-plugins-worker`. Uncertain
  runs need owner reconciliation. Run the new core and module migrations.
  The isolated Cloud Run Jobs adapter (`@owneverything/mod-remote-plugins/cloud-run`)
  runs pre-provisioned, digest-checked jobs through the Admin API with `fetch`;
  configure it with `OWNEVERYTHING_REMOTE_PLUGINS_CLOUD_RUN_*`.

- Source workspace storage (ADR 0048, plugin API 0.4.11). The experimental
  `source.repository` port creates one repository per installation, records
  candidate revisions on `candidates/<id>` branches, reads trees, files and
  history, promotes to `main` only as a fast-forward from the approved
  revision, and writes Git bundles. The new `@owneverything/source-git`
  package provides a bare-repository adapter
  (`OWNEVERYTHING_SOURCE_REPOSITORY_PATH`) and a Forgejo/Gitea adapter with
  API repository creation, askpass-only credentials and push mirrors. New
  `pnpm source candidate|export` commands; with an adapter configured,
  `pnpm backup export` adds a checksummed bundle and `pnpm backup restore`
  verifies it and can re-import it with `--source-repository`. Set
  `OWNEVERYTHING_INSTALLATION_ID` to use them. Previews, approval and
  publication remain future work.
- Plugin API 0.4.14: managed agents can open Customize requests linked to a
  granted project or a published brief naming them, and save or edit their own
  task proposals. Only the responsible person applies; requests record the
  proposing agent and run separately from the applier, and brief changes withdraw
  pending agent proposals (ADR 0040). Both agent mutations are marked
  `agentInvocable` (ADR 0039). Run the new Customize migration.

- Plugin API 0.4.12 adds an optional GitHub module (ADR 0049): a signed
  `POST /api/github/events` webhook (1 MiB bound, `X-Hub-Signature-256`)
  recording pull requests, issues, releases and workflow runs for connected
  repositories, deduplicated by delivery ID and event identity; automatic and
  manual links to tasks and tickets validated through Projects' and Support's
  public actions; a metadata-only `github.pull_request.merged` event once per
  merged pull request and linked task; a GitHub page, record panel, Home review
  count from each member's own login, and the optional `recordSections` web
  contribution that adds GitHub sections to task and ticket panels. No calls
  are made to GitHub; the experimental `github.client` port names the future
  outbound boundary. Configure `OWNEVERYTHING_GITHUB_WEBHOOK_SECRET`, run the
  new GitHub migration, and never grant the service-only `github:ingest`.

- Issue tracking on Projects (ADR 0046): project keys and stable `KEY-123` task
  identifiers backfilled by an append-only migration, per-project workflows
  published as configuration with preview, status mapping and revert, priority,
  workspace labels, estimates, one level of sub-issues, cycle-checked blocking
  relations and per-task activity. Plugin API 0.4.15.

- Plugin API 0.4.16 adds an optional Calendar module (ADR 0050): one team
  calendar per workspace and a private personal calendar per member, shared by
  their owner with the workspace or named members; events with wall-clock times
  in an IANA zone, simple daily/weekly/monthly recurrence with until dates and
  per-occurrence overrides, member and CRM contact attendees with
  self-service responses, project/deal/ticket/document links checked through
  public actions, and in-app reminders on Home. Month, week and agenda views,
  an event record panel, `.ics` export and hash-stored, revocable subscription
  links at `/api/calendar/feeds/<token>.ics`. Declares the experimental
  `calendar.provider` port; no sync ships. The test harness gives viewers
  `calendar:feed` and treats `calendar:serve` as service-only. Run the new
  Calendar migration and grant `calendar:read`, `calendar:write` and
  `calendar:feed` in host role maps.

- OpenTelemetry export (ADR 0052), off unless `OWNEVERYTHING_OTEL_ENDPOINT` is
  set: OTLP/HTTP spans for action executions, outbox delivery attempts, worker
  cycles and API routes; action latency, outbox lag and worker cycle metrics;
  MCP audit lines as log records. Telemetry carries identifiers and outcomes,
  never content. Core depends on `@opentelemetry/api` only and accepts
  injected providers (`createPlatform(..., telemetry)`, `ServerHost.telemetry`,
  `traceRoute`); the SDK and exporters live in the new
  `@owneverything/telemetry` package, which modules may not import.

- Plugin API 0.4.17 adds document comments, backlinks and templates (ADR
  0051): document-level threads with author-only edits, tombstone deletion,
  resolve and reopen with expected versions; mentions limited to members who
  can read the document, listed under **Document mentions** on Home; a
  `document_references` table written on every page revision and shown as
  **Linked from** on pages and as a **Documents** section on task, ticket, deal
  and company panels, filtered by current access; template pages with
  `{{title}}`, `{{date}}` and `{{author}}` filled in once by **New from
  template**; C, R and ? shortcuts; and the metadata-only
  `documents.comment.changed` event. Run the new Documents migration.

- Plugin API 0.4.22 adds an optional Reports module (ADR 0055): read-only
  operating reports on issues, support, sales, operations, messages and
  documents, computed on request from new module-owned aggregate read actions
  (`projects.task.stats`, `support.ticket.stats`, `ops.alert.stats`,
  `messaging.message.stats`, `documents.document.stats`) and CRM's pipeline,
  summary and forecast actions, under the caller's own permissions. A Reports
  page with a 4/12/26-week UTC window and previous-window comparison, labelled
  stat tiles, SVG charts with table views, per-report CSV export and Home
  headline tiles. Support reports first-response and resolution SLA attainment
  against ADR 0053's stored due times, and Sales a weighted pipeline and
  forecast labelled as estimates. No data is never shown as zero, and money is
  never combined across currencies. Reports owns no tables and needs no
  migration; grant `reports:read` to every role.

- Add an optional Memory plugin for signed Slack event capture, private transcript
  review, versioned implementation briefs, explicit company/agent publication and
  atomic support-ticket linking. Source changes invalidate published access.
- Add the Memory browser surface, read-only brief retrieval through existing MCP,
  append-only migrations, integration/browser tests and operator setup guidance.
  Slack replies, history import and AI drafting remain future work.

- Reviewed bulk Support triage for up to 50 explicitly selected tickets. Status,
  priority, queue and assignment changes invoke existing ticket policies and
  commit atomically with expected-version checks, retries and outbox events.

- A compact Home message inbox contributed by Messaging through the shared Home
  contract. Mentions and direct messages page across accessible conversations,
  open replyable thread panels and support explicit, retry-safe acknowledgement.

- Compact document library with space navigation in the shared sidebar and
  expandable creation/access panels. Space and page/file creation retain retry
  keys after lost responses.

- Dense Support inbox with server-side priority, assignment, queue and company
  filters, reloadable filter links and paged results. Directory permissions are
  optional for ticket presentation. Run the new Support filter-index migration.

- Plugin API 0.4.4 adds optional native browser contributions for records, Home,
  search, the persistent composer, module URL state, transient forms, draft
  protection and confirmation panels (ADRs 0026–0032). Existing contributions
  remain compatible. Native code still executes in the trusted application;
  these presentation contracts do not introduce sandboxed plugin execution.

- CRM server search and linked customer/contact/deal panels, project portfolio
  search with complete task progress, and accessible message-history search
  with thread context and replies. Searches page stored data and recheck current
  access. Run the new Messaging history-index migration before starting.

- Reviewed atomic bulk task changes for up to 50 explicitly selected tasks.
  Existing task policies, expected versions, retry receipts and outbox events
  apply; a conflict rolls the entire batch back.

- A deadline calendar with complete per-day task counts, paginated day agendas,
  assignment/text filters and persistent month/day context. Date ranges are
  applied before task-search pagination. This plans task deadlines without
  external calendar synchronization or meeting scheduling.

- An owner-only native extension inventory in Customize: installed manifest
  versions, actual action overrides, adapter registration, configuration schema
  metadata and JSON export. It does not expose credentials or configuration
  values, install code, or imply runtime isolation or provider health.

- Unsaved record protection for task/CRM/ticket forms, message replies and
  customization requests; in-flight writes block dismissal. Documents and agent
  controls now use expandable confirmation sidebars for in-app decisions.
  Browser refresh warnings remain browser-owned.

- Workspace search over Tasks, Tickets and Documents with independent source
  pagination, keyboard access and record-panel results. Private document grants
  are applied before pagination and checked again when opening a result. Native
  customer modules can contribute the same bounded search interface (ADR 0030).

- Expandable side panels for CRM, Projects and Support forms and Messaging's
  channel, direct-message and conversation pickers. The optional host-supplied
  native-dialog adapter preserves form state, cancellation and pending-write
  guards without module imports from the host (ADR 0029).

- Customize requests with a persistent compact composer, private paginated
  history, versioned notes and explicit review of task or onboarding-template
  proposals. Applying a proposal invokes the existing authorized business action
  atomically with its linked result. Customer modules can provide the same
  optional composer contract (ADR 0028). This does not generate agent replies or
  execute untrusted code. Enable the new module and run its migrations to use it.

- A dense authenticated Home work queue with server-side search across projects,
  assignment/status/due-date filters, due-date pagination, record panels and
  private saved views. Filter links survive reloads; saved views use versioned,
  idempotent actions without granting permission to edit tasks. Native modules
  can contribute their own Home view and receive a namespaced URL-state port
  (ADR 0027). Run the new Projects migration before starting the updated app.

- Shared record panels for Projects tasks/projects and Support tickets. Native
  plugins can contribute authorized detail views through `WebModule.records`;
  the host handles deep links, history, focus, and expansion while modules keep
  their business actions (ADR 0026). Task lookup rechecks managed-agent project
  grants on every access. Panel edits refresh underlying lists without resetting
  their current filters.

- Workspace agent management with encrypted provider connections, model allowlists,
  credential validation and rotation, versioned provider selection, estimated
  monthly budgets, concurrency limits, per-attempt usage and explicit recovery.
  Owners can inspect worker health and manage interrupted attempts from Agents.
  The existing operator adapter remains available outside managed usage budgets
  (ADR 0025). Configure `OWNEVERYTHING_AGENT_ENCRYPTION_KEY` on web and worker;
  retain it separately from database backups.

- Two separately composable managed onboarding provider adapters with explicit
  per-request credentials/model selection, non-inference model metadata checks,
  bounded requests and normalized token usage (ADR 0024). Existing operator
  configuration remains compatible.

- Capability ports and adapter plugins (ADR 0023, plugin API 0.4.3). Manifests
  may declare `provides`; plugins receive a `PortRegistry` in `install`. The
  onboarding agent's model call is the first port, `agents.onboarding-draft`
  (experimental), and the Anthropic client is now the separately composable
  `agents-anthropic` adapter plugin with injected configuration.
  `runAgentOnce` now takes the adapter as a required third argument.

- Opt-in onboarding agents with explicit project/channel/space grants, durable
  model runs, versioned human review, and atomic creation of a handoff page,
  tasks and channel post. One server-configured Anthropic adapter, a dedicated
  worker/Compose profile, and bounded manual retry after uncertain outcomes.
- Managed agent resource authorization and attribution (plugin API 0.4.2),
  with access rechecked before overrides, approvals and receipt replay.
- Direct links to generated documents, projects and conversations, and browser
  acceptance coverage using a deterministic provider without paid model calls.

- Reusable agent brief and standalone onboarding handoff plugin, with explicit
  channel opt-in, service authorship, retry-safe delivery and browser/export/
  restore acceptance evidence. Compatible upgrade fixture limits are documented.
- Messaging service publisher grants and actions (plugin API 0.4.1), with
  channel-owner administration, revocation and organization isolation.
- Continuous document editing with Markdown formatting, slash commands, checklists,
  source editing, keyboard saving, draft protection and Markdown downloads.

- Independent plugin archives and `plugins.json`, with pinned versions/checksums,
  explicit grants, generated server/browser imports and candidate-only validation
  and builds. `pnpm plugins prepare` does not require an application PR.
- Standalone platform distribution via `pnpm package:installation`; `--from`
  upgrades an existing installation while preserving its plugins and source.
  The acceptance test exercises an unchanged external plugin on platform 0.1.1
  and 0.1.2, including UI, persisted actions and incompatible-package rejection.

- `@owneverything/host` package (ADR 0013): the web shell, route options, HTTP
  handlers, platform factory and operator CLIs, composed by a customer
  repository through `defineWebHost` and `defineServerHost`. `apps/web` is
  now the reference installation that consumes it.
- `templates/customer/`, a minimal customer repository with an example
  plugin, a contract test and upgrade instructions.
- `pnpm create-plugin <name>` (from `@owneverything/host/cli`) scaffolds a
  plugin skeleton with a literal `apiVersion`, commented examples of each
  extension point, a contract test and a README, in the customer template and
  the reference app. It never prompts and never overwrites.
- `@owneverything/testing`, a test harness for plugin and integration tests:
  a migrated platform with a fresh workspace, members with role permissions,
  principals, bound action calls, `ActionError` assertions and outbox
  draining. It refuses databases not named as disposable.
- The customer template's contract test uses the harness, and a new upgrade
  test shows that a plugin whose declared API range the platform has moved
  past fails composition with the plugin and both versions named.
- Committed plugin API snapshot (`docs/api/plugin-api.json`), regenerated with
  `pnpm api:snapshot`. A test fails when the surface drifts from it and
  requires a `PLUGIN_API_VERSION` bump for breaking changes. Customer
  repositories run the same generator from `@owneverything/host/cli`, and
  `pnpm api:snapshot check` lists what an upgrade changed.
- Read-only MCP server (`@owneverything/mcp`, `pnpm --silent mcp`): an
  operator-started stdio process that exposes every read action as a tool for
  one explicit agent principal, with the full action contract as a resource
  and one audit line per call on stderr (ADR 0016). Mutations are not exposed.
- Application container image (`deploy/Dockerfile`) with a small `runtime`
  target and a `tools` target for migrations, operator commands and the worker.
- Self-hosting Compose profiles (`app`, `worker`, `ops`) with a one-shot
  migration job and a documented install, upgrade and rollback procedure.
- `GET /api/health` readiness endpoint used by the image and Compose healthchecks.
- Tag-driven release workflow that verifies the build, publishes images to the
  GitHub Container Registry and creates a GitHub release.
- Internal messaging: channels, threads, direct messages, mentions, inbox and
  unread state.
- Team access administration with invitations, and Documents with shared and
  private spaces, pages, files and revision history.
- Persistent Support tickets with configurable intake, routing and assignment
  policies.
- Persistent Projects with a configurable deal-won onboarding handoff.
- Company sign-in (local accounts and OIDC), workspace memberships and
  persistent CRM web actions.
- Persistent CRM records with executable plugin actions, retry receipts and
  custom attributes.
- Modular web workspace with adaptive themes and interactive demos.
- Plugin manifest validation against `PLUGIN_API_VERSION`, and CI.
- Postgres outbox event bus on Drizzle; TanStack Start adopted for the web app.
- Platform scaffold with architecture decision records, contracts, the core
  event bus and module boundary checks.

### Changed

- Long upgrade, restore, plugin, agent-recovery, customization and browser
  acceptance checks now run on demand through the Extended acceptance workflow.
  Automatic CI retains type checks, module boundaries, regular tests, production
  builds and container smoke coverage.

- Test the supported minimum Node 22.18.0 in CI. Supported versions are
  Node 22.x from 22.18.0, or Node 24 and newer, matching the locked tooling.

- All workspace packages are versioned together, starting at 0.1.0.
- The bundled development Postgres now publishes on `127.0.0.1` by default
  (`OWNEVERYTHING_PG_BIND` overrides it) and accepts `OWNEVERYTHING_PG_PASSWORD`.
- Renamed the application to OwnEverything.
- Documented the collaboration and customization roadmap.
- Rewrote the README for newcomers.

### Fixed

- Closing a record panel while a save is in flight now waits for the save and
  then closes, instead of being silently dropped; a failed save keeps the
  editor. Panel navigation no longer commits search state captured before the
  save finished.
- Ops, Automations and Memory pages use the shared module section, empty-state
  and checkbox layout; every module has its own navigation icon; the
  Installed extensions list says adapters are "registered" rather than
  "available"; and the populated preview seeds fictional Ops, Automations and
  Memory data.
- Work-queue and project-portfolio dates resolve after browser hydration, with
  date-dependent queries waiting for the local day. This avoids hydration errors
  when the browser and server are on different dates.

- Deadline-calendar hydration now highlights the browser's local day when it
  differs from the server's date, including after direct-link reloads.

- Reference installation and backup manifests include the Agents page and its
  typed run event; regression coverage uses the application's actual composition.

- The web process closes its database pool on `SIGTERM` when the embedded
  worker is disabled, so containers stop promptly.
- Projects refresh stale data, and Support guards against conflicting saves.

[Unreleased]: https://github.com/OwnEverythingAI/owneverything/compare/v0.10.0...HEAD
[0.10.0]: https://github.com/OwnEverythingAI/owneverything/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/OwnEverythingAI/owneverything/compare/v0.8.2...v0.9.0
[0.8.2]: https://github.com/OwnEverythingAI/owneverything/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/OwnEverythingAI/owneverything/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/OwnEverythingAI/owneverything/compare/v0.7.4...v0.8.0
[0.7.4]: https://github.com/OwnEverythingAI/owneverything/compare/v0.7.3...v0.7.4
[0.7.3]: https://github.com/OwnEverythingAI/owneverything/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/OwnEverythingAI/owneverything/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/OwnEverythingAI/owneverything/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/OwnEverythingAI/owneverything/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/OwnEverythingAI/owneverything/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/OwnEverythingAI/owneverything/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/OwnEverythingAI/owneverything/releases/tag/v0.5.0
