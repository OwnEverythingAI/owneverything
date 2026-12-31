# 0107. Zero-Deploy Runtime UI Plugins (Sandboxed Workspace Views & Local-First Publishing)

- **Status:** Accepted
- **Date:** 2026-12-30
- **Extends:** ADR 0002 (Module isolation), ADR 0003 (Plugin architecture), ADR 0004 (Transactional outbox), ADR 0044 (Remote plugins and execution gateway), ADR 0062 (Personal AI connections and operational authority), ADR 0071 (Design system cascade layers), ADR 0073 (One app frame), ADR 0076 (Tools presented for a model), ADR 0093 (Desktop inline workspace WebView)
- **Narrowly supersedes:** ADR 0081 Decision 5 ("No arbitrary code execution") strictly for separate, explicitly owner-approved Runtime UI Plugin artifacts; ADR 0081 Declarative Custom Modules themselves remain strictly declarative and code-free.

## Context

OwnEverything provides four extension mechanisms prior to this decision:

1. **Build-time plugin packages (ADR 0018):** Full React UI and SQL migrations, but require building and redeploying the entire application image.
2. **External apps & remote plugins (ADR 0044, ADR 0070):** Installable at runtime, but backend-only (webhooks, HTTP/MCP tools, isolated background runs) with no UI rendering boundary.
3. **Declarative custom modules (ADR 0081):** Zero-deploy Postgres tables, MCP tools, and sidebar views, but limited to fixed `cards | board | table` layouts.
4. **Cross-module live embeds (ADR 0069):** Compose pre-compiled module views inside Documents, but cannot render bespoke dashboards or custom interactive controls.

Operators, consultants, and AI-assisted teams increasingly want bespoke interactive dashboards, trackers, and operational views directly in their workspace sidebar—authored locally with coding agents in a normal directory or drafted over MCP—and published to self-hosted or managed workspaces with zero rebuilds and zero separate app hosting.

Unlike a single-user local IDE, OwnEverything is a multi-user web application holding live session cookies, email connections, approvals, and sensitive business records. Running agent-authored or third-party JavaScript in the host DOM would compromise every viewer's session and bypass least-privilege authorization.

## Threat Model & Security Boundaries

This decision establishes an explicit, honest browser isolation boundary:

- **Guaranteed by the boundary:**
  1. **Host DOM, cookie, and storage isolation:** UI plugins execute inside a unique opaque (`null`) origin iframe (`sandbox="allow-scripts allow-forms"`, reinforced by HTTP `Content-Security-Policy: sandbox allow-scripts allow-forms; ...`). Plugin code cannot access host DOM, `document.cookie`, `localStorage`, `IndexedDB`, `oe_user_` tokens, or `/api/actions` directly (`Origin: null` is rejected and `connect-src 'none'` blocks fetch/XHR/WebSocket).
  2. **Navigation containment (Web & Desktop `wry`):** Host responses carry a path-scoped `frame-src <origin>/api/ui-plugins/` CSP directive (using `workspace.config.baseURL` when configured), unmatched `/api/ui-plugins/*` subpaths return a plain `404` (and `createServerEntry` converts any 3xx redirect under `/api/ui-plugins/*` to `404`), and auth routes (`/login`, `/setup`, `/oauth/*`) send `frame-ancestors 'none'`. This prevents iframe self-navigation or redirect chains to `/login` (which would otherwise engage ADR 0093's `auth_in_progress` state machine in `apps/desktop`) or arbitrary external origins. Note: Web containment is verified in Chromium Playwright tests (direct + redirect attempts); native macOS WKWebView verification should be run before shipping Desktop builds that rely on this boundary. Note also that host `frame-src` restricts external iframes in build-time customer modules unless a host explicitly supplies its own `frame-src` directive.
  3. **Default-deny, resource-scoped server authorization:** Plugins call OwnEverything exclusively through a single-use `MessageChannel` bridge routed to `POST /api/ui-plugins/:pluginId/actions`. The server intersects viewer RBAC permissions with the approved revision's declared capability grants and module-owned `uiPluginCallable` opt-in rules. In V1, any UI-plugin-initiated mutation that workspace approval policy would intercept into `workspace_approvals` fails closed with `FORBIDDEN` rather than queuing an approval without plugin revalidation.
  4. **Human-only publication, metadata control, and rollback:** Personal AI Connections and browser owners may author immutable draft revisions (including proposed `name`, `description`, and `icon` hashed into `contentSha256` without mutating the live plugin), but only an authenticated human workspace owner (`app:manage`) may approve, publish, enable, roll back, or delete a plugin, bound to `expectedVersion` and `contentSha256`. Approving a revision automatically supersedes older pending drafts so stale drafts cannot later downgrade the live plugin.
  5. **Synthetic preview before approval:** Unapproved draft revisions preview exclusively against deterministic host-supplied synthetic fixtures, never executing unreviewed code against live workspace data.
- **Explicit residual risk (not claimed as guaranteed):**
  - Browsers retain residual network side channels (notably WebRTC STUN and WebKit `<link rel="preconnect">`). This architecture therefore does **not** claim mathematical zero-exfiltration; executable UI plugins are treated as owner-reviewed installed workspace code whose granted read scopes represent real data disclosure.

## Decision

1. **Core-owned persistence with immutable revisions and retained audit history.**
   Add three core Postgres tables under `packages/core/src/workspace/ui-plugin-schema.ts`:
   - `workspace_ui_plugins`: mutable shell (`id`, `organization_id`, `slug`, `name`, `description`, `icon`, `enabled`, `active_revision_id`, optimistic `version`), mounted exclusively at `/ui/$slug` to avoid cross-table slug races with built-in apps and ADR 0081 custom modules.
   - `workspace_ui_plugin_revisions`: immutable append-only content snapshots (`sdk_version`, `summary`, `capabilities_json`, `css_body`, `js_body`, `content_sha256`, `byte_size`, actor attribution). `html_body` is omitted; plugins render exclusively via `js_body` and `css_body` into `<div id="oe-root">`.
   - `workspace_ui_plugin_revision_events`: immutable lifecycle and approval ledger (`draft_created`, `approved`, `discarded`, `activated`, `rolled_back`, `disabled`, `plugin_deleted`) retained independently of plugin deletion.
   - Enforced server-side quotas: `css_body <= 64 KiB`, `js_body <= 220 KiB`, combined `<= 256 KiB`, max 25 capability grants per revision, max 50 revisions per plugin, max 20 pending drafts per organization, and max 20 MiB aggregate plugin source storage per organization. Enabled UI plugins share `OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS` under a transactional advisory lock.
   - `workspace.uiPlugin.create` and `workspace.uiPlugin.revision.create` are added to the narrowly bounded large-body allowlist (384 KiB) in both `/api/actions` and `/api/mcp`.

2. **Same-origin opaque sandbox frame without CSP nonces.**
   - Serve frames at `GET /api/ui-plugins/:pluginId/revisions/:revisionId/frame` using session-cookie-only authentication (rejecting `oe_user_` bearer tokens), requiring `Sec-Fetch-Site: same-origin` (so iframe self-reloads arrive as `cross-site` and fail closed), and rejecting non-`iframe` `Sec-Fetch-Dest` values (blocking direct top-level visits).
   - Send `Content-Security-Policy: sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'`. Nonces are deliberately omitted because plugin JavaScript can read `script.nonce` to authorize external script/module/style loads and because nonces disable inline `style=""` attributes.
   - Write-time validation rejects `</script`, `<!--` in `js_body` and `</style` in `css_body`.
   - The frame injects OwnEverything design tokens (`tokens.css` variables + live `data-theme`), a frozen `window.oe` bridge (`sdkVersion: 1`), and a tiny frozen zero-dependency DOM/SVG helper `window.oe.ui` (`h`, `svg`, `mount`, `clear`).
   - Host responses add a baseline `frame-src <origin>/api/ui-plugins/` directive in `packages/host/src/server/entry.ts` (appending when an existing CSP omits `frame-src`) while continuing to allow `srcDoc` email previews.

3. **Single-use `MessageChannel` bridge (`sdkVersion: 1`).**
   - On initial iframe `load`, the host creates a fresh `MessageChannel` and transfers `port2` once via `postMessage`. Any subsequent `load` event revokes the port and renders a host recovery prompt.
   - The minimal V1 bridge exposes `oe.ready`, `oe.context`, `oe.action(action, input, opts?)` (server auto-generates an idempotency key for mutations when omitted), `oe.onRefresh(cb)` (coalesced, generic module-level refresh hints only—never organization or record IDs), `oe.navigate({ module, recordType?, recordId? })` (user-gesture gated and ignored during mount grace window), and `oe.onThemeChange(cb)`. Host-controlled confirmation dialogs, toasts, and AI prompt launchers are excluded from plugin control.

4. **Default-deny `uiPluginCallable` contract and first-class `Actor` provenance.**
   - `ActionDefinition` adds `uiPluginCallable?: boolean` (default `false`) and requires an explicit `uiPluginScopeCheck: (grant, input) => boolean` declared by owning modules (ADR 0002). Actions with `riskTier` of `"admin"` or `"external_effect"`, or non-empty `secretResultFields`, cannot register as `uiPluginCallable: true`.
   - `Actor` (user variant) adds optional `uiPlugin: { pluginId, revisionId, contentSha256 }`. `ActionRuntime.execute` records this provenance in `action_receipts`, outbox events, and the Audit view (`workspace.audit.*`), intersects `allowedActions` (never overwriting prior restrictions), namespaces retry keys by `(pluginId, userId, key)`, prevents `direct_human` execution authorizations, enforces workspace emergency-pause blocks against delegated UI plugin mutations, and fails closed (`FORBIDDEN`) if a workspace approval policy would intercept a UI plugin mutation into `workspace_approvals`.
   - Initial audited allowlist: Projects (`projects.project.list`, `projects.task.list`, `projects.task.get`, `projects.task.create`, `projects.task.update` scoped to approved `projectIds`) and Custom Modules (`workspace.customModule.get`, `workspace.customModule.record.list`, `workspace.customModule.record.get`, `workspace.customModule.record.create`, `workspace.customModule.record.update` strictly bound to declared `moduleSlugs`).

5. **Local-first authoring + one-command publishing (`pnpm ui-plugin`).**
   - A standard local directory format (`plugin.json`, `index.js`, `styles.css`) lets developers and local coding agents author, test, and version-control UI plugins with normal files and git.
   - `pnpm ui-plugin init|validate|dev|push` scaffolds a plugin folder, validates bounds/safety locally, serves a local hot-reloading sandbox preview against synthetic data, and publishes a new immutable draft revision to any local, self-hosted, or cloud OwnEverything workspace over `/api/actions` using a Personal AI token—ready for one-click owner approval at `/ui/$slug`.

## Consequences

- Workspaces gain zero-deploy custom interactive dashboards and operational pages across Cloud, self-hosted, and Desktop Local Mode without sacrificing multi-user session isolation or ADR 0002 module boundaries.
- Owners can review exact capability diffs, resource scopes, and source code against synthetic previews before activating any agent-authored UI revision, and can roll back or disable instantaneously.
- Home screen widget slots, custom-module view tabs, Document embeds, and optional scoped KV state remain clean Phase 2 extensions once V1 usage validates demand.
