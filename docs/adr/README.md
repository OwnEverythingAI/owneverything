# Architecture Decision Records

An ADR captures one decision: the context, the options, what was chosen, and
the consequences. ADRs are numbered, dated, and written for a public reader
(no customer names, pricing, or pilot details). To change a decision, write a
new ADR and note what it supersedes.

Start with [ADR 0061](0061-v05-reset.md) for the `v0.5` architecture boundary,
and copy [`0000-template.md`](0000-template.md) when proposing a new ADR.

> **Note on numbering:** Eleven `v0.4` ADRs covering removed subsystems
> (`0022`, `0028`, `0033`, `0035`, `0037`, `0040`, `0048`, `0052`, `0056`,
> `0057`, `0059`) were pruned as part of the `v0.5` reset ([ADR 0061](0061-v05-reset.md)).
> Remaining ADR numbers are preserved so cross-references stay stable.

---

## Core Platform & Architecture

| # | Title | Summary |
| --- | --- | --- |
| 0001 | [Apache 2.0 license](0001-apache-2-license.md) | Open-source licensing for the platform and packages. |
| 0002 | [Module isolation](0002-module-isolation.md) | Strict module boundaries enforced by dependency rules. |
| 0003 | [Plugins are the customization contract](0003-plugins-are-the-customization-contract.md) | Extensions use typed contracts rather than forks. |
| 0004 | [Postgres outbox for events](0004-postgres-outbox-for-events.md) | Transactional outbox for reliable event delivery. |
| 0005 | [TanStack Start for the web application](0005-tanstack-start-web-framework.md) | Full-stack React web framework and SSR routing. |
| 0006 | [Drizzle for the query layer and migrations](0006-drizzle-query-layer-and-migrations.md) | Typed SQL queries and explicit forward migrations. |
| 0007 | [Executable plugin actions and CRM storage](0007-executable-plugin-actions-and-crm-storage.md) | Action execution pipeline and module-owned tables. |
| 0014 | [Core workspace actions over shared entities](0014-core-workspace-actions.md) | Shared workspace entities and core action registry. |
| 0015 | [Configuration is an input to built-in policy actions](0015-configuration-as-policy-input.md) | Database-authoritative configuration driving built-in policies. |
| 0023 | [Capability ports and adapter plugins](0023-capability-ports-and-adapter-plugins.md) | External integrations sit behind typed capability ports. |
| 0024 | [Explicit managed provider adapters](0024-managed-provider-adapters.md) | Explicit provider selection, bounded calls, and usage reporting. |
| 0054 | [Unified in-app notifications](0054-unified-notifications.md) | Core `workspace_notifications` store, preferences, and Home Inbox (legacy dual-list clauses superseded by ADR 0061). |
| 0060 | [Audit surface over receipts and events](0060-audit-surface.md) | People-only `workspace.audit.*` reads over receipts and events. |
| 0061 | [v0.5 Reset: aggressive pruning, runtime catalog, and unified agent OS](0061-v05-reset.md) | `0.5.0` boundary: runtime App Catalog, 2-container Compose, and unified Agent OS. |
| 0063 | [Bridge-first Slack notifications, team approvals, and scale-to-zero control plane](0063-bridge-first-slack-notifications-and-scale-to-zero-control-plane.md) | Scale-to-zero control plane boundaries and Slack approval bridges. |
| 0082 | [Always-on Fly Machines and idle-sleeping Neon Postgres](0082-always-on-fly-machines-and-idle-sleeping-neon.md) | Always-on per-tenant Fly Machines with zero-idle-query embedded workers and idle-sleeping Neon Postgres (supersedes ADR 0063's scale-to-zero Fly Sprites hosting model). |
| 0084 | [Send barrier, signed suppression reconciliation, and autostart quiescence hardening](0084-send-barrier-suppression-reconcile-and-autostart-hardening.md) | `autostart: false`, fail-closed writer quiescence, `OWNEVERYTHING_SEND_BARRIER`, signed `POST /api/internal/suppressions/reconcile`, and OAuth broker/self-host export hardening (amends ADR 0082). |

## Authentication, Distribution & Operations

| # | Title | Summary |
| --- | --- | --- |
| 0008 | [Company authentication and authenticated web actions](0008-company-authentication-and-web-actions.md) | Workspace sessions and authenticated web action dispatch. |
| 0011 | [Team access and document spaces](0011-team-access-and-document-spaces.md) | Roles, member management, and space-level grants (supersedes ADR 0008's operator-only browser admin restriction). |
| 0013 | [Distribution and the customer repository](0013-distribution-and-customer-repository.md) | Pinned platform packages and customer repository template. |
| 0017 | [Installation preflight and portable handoff](0017-installation-maintenance-and-handoff.md) | Doctor checks, backups, and portable self-host handoff. |
| 0018 | [Independent plugin packages and prepared installations](0018-independent-plugin-packages.md) | Manifest-driven plugin packages and prepared builds. |
| 0019 | [First-owner setup in the browser](0019-first-owner-browser-setup.md) | Browser bootstrap flow for the first workspace owner. |
| 0038 | [Publish platform source packages to npm](0038-publish-source-packages-to-npm.md) | Public `@owneverything/*` npm publishing with tarball verification. |
| 0088 | [Hosting-console sign-in and billing link](0088-hosting-console-sign-in.md) | Opt-in, token-based owner sign-in from a hosting console, and a link back to its billing page. |
| 0100 | [Configurable 30-day sliding workspace browser sessions](0100-configurable-30-day-sliding-workspace-sessions.md) | 30-day default sliding browser session lifetime with `OWNEVERYTHING_SESSION_TTL_SECONDS` bounds (15m–90d) and live Postgres revocation (supersedes ADR 0008's one-day expiry clause). |

## Modules & Core Workflows

| # | Title | Summary |
| --- | --- | --- |
| 0009 | [Persistent Projects and deal-won onboarding](0009-persistent-projects-and-onboarding.md) | Core Projects module and CRM handoff workflow. |
| 0010 | [Support intake and optional project links](0010-support-intake-and-project-links.md) | Support tickets and cross-module project links. |
| 0012 | [Internal messaging](0012-internal-messaging.md) | Workspace channels and threaded messages. |
| 0020 | [Explicit channel grants for service publishers](0020-explicit-service-publishers.md) | Opt-in service authorship in messaging channels. |
| 0021 | [Markdown document editing](0021-markdown-document-editor.md) | Rich document editing backed by versioned Markdown. |
| 0034 | [Conversation memory and Slack capture](0034-conversation-memory-and-slack-capture.md) | Opt-in capture, reviewed company briefs, and agent retrieval. |
| 0036 | [Customer Inbox and reviewed external email](0036-customer-inbox-and-reviewed-email.md) | Mailbox capture, Gmail sync, and reviewed outbound email. |
| 0041 | [Outbound chat replies](0041-outbound-chat-replies.md) | Human-approved Slack thread replies with reconciliation. |
| 0042 | [Telemetry intake and Ops tickets](0042-telemetry-intake-and-ops-tickets.md) | Signed alert webhooks, deduplication, and Ops intake. |
| 0079 | [Ops alerts route to Projects first, and sources store their own secrets](0079-ops-alerts-route-to-projects-and-stored-source-secrets.md) | Amends 0042: Projects tasks as the primary alert target, alerts kept when a target app is disabled, and per-source signing secrets stored encrypted. |
| 0043 | [Typed automations as configuration](0043-typed-automations.md) | Event-driven rules with typed conditions and actions. |
| 0045 | [Messaging interactions: editing, deletion and reactions](0045-messaging-interactions.md) | Versioned message edits, tombstones, and reactions (supersedes ADR 0012's immutability rule). |
| 0046 | [Issue tracking on Projects](0046-issue-tracking-on-projects.md) | Project keys, workflows, priorities, labels, and relations. |
| 0047 | [CRM pipelines, activities and forecasting](0047-crm-pipelines-activities-and-forecasting.md) | Deal pipelines, activities, timelines, and weighted forecasts. |
| 0049 | [GitHub intake](0049-github-intake.md) | Signed GitHub webhooks for PRs, issues, releases, and runs. |
| 0050 | [Team calendar](0050-team-calendar.md) | Shared/personal calendars, recurrence, attendance, and ICS feeds. |
| 0051 | [Document comments, backlinks and templates](0051-document-comments-backlinks-and-templates.md) | Document threads, mentions, backlinks, and templates. |
| 0053 | [Support desk policies](0053-support-desk-policies.md) | Queue workflows, business-hour SLAs, assignment, and merging. |
| 0055 | [Operating reports](0055-operating-reports.md) | On-demand permissioned aggregate reports across modules. |
| 0066 | [Linear-grade issue tracking](0066-linear-grade-issue-tracking.md) | Cycles, milestones, triage, comments, and optimistic issue canvas. |
| 0067 | [Notion-grade documents](0067-notion-grade-documents.md) | Nested page tree, 500k auto-save, rich blocks, images, and inline comments. |
| 0068 | [Attio-grade CRM](0068-attio-grade-crm.md) | Zero-DDL custom objects/attributes, lists, timeline, CSV I/O, and enrichment. |
| 0078 | [An automation's call to an approve-by-default external tool waits for approval](0078-automations-honour-external-tool-approval.md) | A rule that invokes an `always_approve` external tool pauses in the Approvals Inbox, like an agent. |
| 0080 | [Support's email channel on a provider-neutral mail port](0080-support-email-channel.md) | Email replies and inbound mail on tickets, the `email.outbound` port, AgentMail, and queued sends with reconciliation. |
| 0081 | [Declarative Custom Modules (Zero-Build Workspace Mini-Apps)](0081-declarative-custom-modules.md) | Runtime-creatable, Postgres-backed workspace modules with typed fields, cards/board/table views, MCP actions, record agent triggers, and bundled Business Memory playbooks. |
| 0085 | [Invoicing and billing module](0085-invoicing-and-billing-module.md) | Native `modules/billing` invoicing, integer minor-unit ledger, idle-safe email/payment-link workers, and signed payment webhook settlement. |
| 0086 | [Broadcast email campaigns and suppressions](0086-broadcast-email-campaigns-and-suppressions.md) | Native `modules/broadcasts` campaigns, composed send-barrier and suppression checks, DB-tx-free idle-safe delivery worker, and RFC 8058 unsubscribe. |
| 0087 | [Live suppression mirroring, billing reconciliation, and custom module schema evolution](0087-live-suppression-mirroring-and-billing-reconciliation.md) | Outbox-driven `SuppressionMirrorPort` for rollback durability, `billing_unapplied_payments` reconciliation and deterministic payment-link keys, and custom module schema evolution. |
| 0089 | [Workspace email connections, one provider webhook and an inline setup card](0089-workspace-email-connections.md) | One connected mail provider account that Outbound and Inbox link to, a server-registered webhook that fans out verified events, and a host setup card that modules contribute uses to. |
| 0102 | [Shared object storage capability port (`core.object-storage`)](0102-object-storage-capability-port.md) | Provider-neutral `ObjectStoragePort` with two-phase immutable upload finalization, presigned URL scrubbing, zero-dependency S3v4 adapter, and Local Disk adapter for Desktop Local Mode. |
| 0103 | [Studio media assets, publisher connections, visual approvals, and resumable publishing](0103-studio-media-publishing-and-approvals.md) | Studio immutable media assets, headless producer idempotency, Connections → Destinations (`dry_run_only`) → Publications model, explicit `StudioPublisherAdapter` ports, ADR 0095 visual approvals, and idle-safe publish worker. |

## UI Shell, Design System & Cross-Module UX

| # | Title | Summary |
| --- | --- | --- |
| 0026 | [Workspace record contributions](0026-workspace-record-contributions.md) | Module-owned record views inside the shared shell. |
| 0027 | [Workspace queries and personal views](0027-workspace-queries-and-personal-views.md) | Authorized server queries and saved personal filters. |
| 0029 | [Host presentation for transient dialogs](0029-transient-panel-presentation.md) | Host-supplied native dialog adapter for create/edit panels. |
| 0030 | [Module-owned workspace search](0030-module-owned-workspace-search.md) | Federated search providers over authorized module records. |
| 0031 | [Record draft navigation](0031-record-draft-navigation.md) | Unsaved-edit protection across shell navigation. |
| 0032 | [Host confirmation panels](0032-host-confirmation-panels.md) | Shared confirmation port for destructive actions. |
| 0065 | [Shared UI primitives, command palette, full-page/peek routing, and SSE sync](0065-shared-ui-command-palette-routing-and-sse-sync.md) | `@owneverything/ui`, Cmd+K palette, peek drawer, and scale-to-zero SSE. |
| 0069 | [Cross-module live embeds, record mention chips, and in-app AI workflows](0069-cross-module-embeds-mentions-ai.md) | Live cross-module embeds, `@` record mentions, and in-app AI helpers. |
| 0071 | [Design system: tokens, cascade layers, and two page frames](0071-design-system-cascade-layers.md) | Unified visual tokens, CSS cascade layers, and page layouts. |
| 0073 | [One app frame, and stylesheets owned by their screens](0073-one-app-frame-and-owned-stylesheets.md) | Every built-in app on the workspace frame, module-owned stylesheets, and the `legacy` layer retired. |
| 0074 | [Agent-first surfaces: Ask your AI, MCP prompts, and tools an AI client can read](0074-agent-first-surfaces.md) | Plugin-declared MCP prompts, the `AskAi` block that copies them, bounded tool results, lean tool schemas and field-level input errors. |

## AI, Agents, MCP & Open Integration Packs

| # | Title | Summary |
| --- | --- | --- |
| 0016 | [A read-only MCP server started by an operator](0016-read-only-mcp-server.md) | Initial stdio MCP surface over workspace actions. |
| 0025 | [Workspace agent connections and usage budgets](0025-agent-connections-and-usage-budgets.md) | Encrypted provider connections, budgets, and usage reconciliation. |
| 0039 | [Remote agent credentials and an HTTP MCP transport](0039-remote-agent-credentials.md) | Hash-stored agent tokens, `POST /api/mcp`, and opt-in mutations. |
| 0044 | [Remote plugins, an execution gateway and isolated runtimes](0044-remote-plugins-and-execution-gateway.md) | External app manifests and run-scoped MCP execution gateway. |
| 0058 | [Workspace-registered agent identities with explicit grants](0058-registered-agent-identities.md) | Named `agent:<slug>` identities with scoped grants and owners. |
| 0062 | [Personal AI Connections and operational authority boundaries](0062-personal-ai-connections-and-operational-authority.md) | Bring-your-own AI subscriptions and human-in-the-loop authority. |
| 0064 | [Underscore-normalized MCP tool names with dotted call compatibility](0064-mcp-safe-tool-names.md) | Client-safe `[A-Za-z0-9_-]` MCP tool names with canonical audit logs. |
| 0070 | [Open integration packs (`app.json` v2), federated external tools, and webhooks](0070-open-integration-packs.md) | External app packs, SSRF-safe outbound tools, and inbound webhooks. |
| 0072 | [Open integration pack Stage 1 refinements](0072-open-integration-packs-stage1-refinements.md) | Discriminated v2 schema, approve-by-default tools, and MCP pinning. |
| 0075 | [A Personal AI Connection publishes automations, one at a time](0075-personal-ai-publishes-automations.md) | Single-rule `automations.automation.*` actions for a member's AI client, with a notification to the member. |
| 0076 | [Tools presented for a model: AI defaults, concise results and finders](0076-tools-presented-for-a-model.md) | An action's `agent` presentation (defaults, concise results, output schema), `support.ticket.search`, generated server instructions and a surface budget check. |
| 0077 | [Hybrid progressive MCP tools for Personal AI Connections](0077-hybrid-progressive-mcp-tools.md) | Everyday direct tools plus safety-tiered `actions_search`, `actions_describe`, `actions_read`, `actions_run`, and `actions_run_destructive` meta-tools. |
| 0083 | [Safe app defaults and approval-gated app enablement over MCP](0083-safe-app-defaults-and-approval-gated-app-enablement-over-mcp.md) | Owner Personal AI and mandatory-approval agent access for `workspace.app.{enable,disable,configureDefaults}` while keeping `workspace.app.configure` browser/CLI-only (supersedes narrow clause of ADR 0062). |
| 0090 | [Desktop multi-thread host and durable store](0090-desktop-multi-thread-host-and-durable-store.md) | Business-first desktop thread host, bundled Node runtime, generation-fenced supervision, single-writer `node:sqlite` worker store, crash consistency, and `AppManifest::commands` window isolation. |
| 0091 | [Desktop semantic MCP gateway and execution policy](0091-desktop-semantic-mcp-gateway-and-execution-policy.md) | Unified `WorkspaceConnection`, pre-dispatch `ExecutionPolicy`, single-workspace loopback `SemanticMcpGateway` over ADR 0077 canonical actions, and explicit `device_execution_grants`. |
| 0092 | [Desktop capability profiles and code environment boundary](0092-desktop-capability-profiles-and-code-environment-boundary.md) | Orthogonal separation of `WorkspaceConnection`, capability profiles, immutable `EnvironmentProvider`, fail-closed driver capability declarations, worktree retention on archive, and conditional Code Panel UI. |
| 0093 | [Desktop single-window inline workspace WebView and OAuth pairing](0093-desktop-inline-webview-and-oauth-pairing.md) | Single-window `Window::add_child` inline workspace WebView, `"webviews"` capability isolation (`Webview<R>`), scoped sign-in navigation state machine, and one-click OAuth 2.1 + PKCE desktop pairing. |
| 0094 | [Desktop single-rail shell, system-browser OAuth, and WebView session handoff](0094-desktop-single-rail-browser-oauth-and-session-handoff.md) | Unified single-rail shell hiding embedded `.app-rail`, system-browser OAuth 2.1 + PKCE with copyable link, and 60-second single-use Better Auth WebView session handoff + enabled-apps discovery. |
| 0095 | [Workspace approval policy and delegated trust](0095-workspace-approval-policy-and-delegated-trust.md) | Two-list approval policy (`extraChecks` + `trustGrants`), 5 governance categories, deterministic 6-layer evaluation, 5 P0 security invariants, durable execution authorizations, and veto windows. |
| 0096 | [Desktop lazy compose, permission pill, and remembered defaults](0096-desktop-lazy-compose-permission-pill-and-remembered-defaults.md) | Lazy pre-send compose drafts (`compose_drafts`), atomic `thread.createAndSend`, orthogonal `LocalApprovalMode` (`standard` \| `accept-edits` \| `full-access`) preserving ADR 0091's workspace `confirm` floor, honest per-driver confinement caveats, and non-`full-access` remembered composer defaults. |
| 0097 | [Desktop multi-repo workspace registry, honest multi-root context, and explicit subthreads](0097-desktop-multi-repo-registry-and-subthreads.md) | Workspace-level repository registry (`workspace_repositories` + `local_repository_checkouts`), registered vs. attached separation, 0-or-1 primary + host-mediated reference repos amending ADR 0092/0096, immutable `environment_revision_id`, workspace-scoped folder grants, 1-level subthreads + optional Lead capability, and local-first Git with optional Workspace GitHub App. |
| 0098 | [Desktop named workspace environments and inline environment selection](0098-desktop-named-workspace-environments.md) | Reusable named `workspace_environments` (built-in Business data only, auto-available single-repo environments, and saved custom multi-repo/read-only profiles), `environment_id` binding seam across Threads, Projects (`project_default_environments`), and Automations (`device_execution_grants`), extensible `runtime_kind`, and BB-style inline Environment picker UI. |
| 0099 | [Desktop secret storage tiers and provider CLI keychain isolation](0099-desktop-secret-storage-and-provider-cli-keychain-isolation.md) | Provider-native macOS CLI isolation (real `HOME` + `--gemini-dir` / `GEMINI_CLI_HOME` / `CODEX_HOME` / `--strict-mcp-config`), lazy startup CLI discovery, 3-tier macOS secret storage (`0600` local file vault for debug/unsigned, versioned `com.owneverything.desktop.v2` OS Keychain for signed releases, Data Protection Keychain for entitled releases), anti-downgrade backend pin, non-orphaning `local_installation_id`, and explicit read-only legacy Keychain recovery (amends narrow clauses of ADRs 0090–0094). |
| 0101 | [Desktop multi-repo environments, parent-folder discovery, and coordinated worktree bundles](0101-desktop-multi-repo-environments-and-parent-folders.md) | Unified real-path multi-repo model (depth-1 parent folders + arbitrary multi-writable repo sets), SQLite `v20` separation of saved definitions / immutable revisions / `managed_worktree_bundles`, resolve-once multi-root path guards, revision- and root-keyed Git/PR targeting, decoupled direct-checkout Changes UI, centralized FIFO-fair checkout leases, and fail-closed unattended automation gating (supersedes ADR 0097 §2). |
| 0104 | [Guided Desktop workspace imports](0104-guided-desktop-workspace-imports.md) | Verified owner mapping in a staged copy, single-import browser consent, unsupported data checks and pairing recovery. |
| 0105 | [Desktop model discovery](0105-desktop-model-discovery.md) | Persisted CLI catalog snapshots, on-demand tab-preview revalidation, and versioned Claude labels while preserving ADR 0099 startup hygiene. |
| 0107 | [Zero-deploy runtime UI plugins](0107-runtime-ui-plugins.md) | Sandboxed same-origin opaque UI plugin frames, default-deny resource-scoped `uiPluginCallable` actions, `Actor.uiPlugin` provenance, human-only hash-bound publication, and local-first CLI authoring. |
