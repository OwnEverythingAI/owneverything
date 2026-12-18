# 0094. Desktop single-rail shell, system-browser OAuth, and WebView session handoff

- **Status:** Accepted
- **Date:** 2026-12-18
- **Extends:** ADR 0093 (Desktop single-window inline workspace WebView and OAuth pairing)
- **Context:** ADR 0088 (Hosting-console sign-in and billing link), ADR 0090 (Desktop multi-thread host and durable store)

## Context

Dogfooding ADR 0093 surfaced two usability regressions in `apps/desktop`:

1. **Duplicate sidebars.** Because the inline workspace WebView rendered the web application's `.app-rail` next to Desktop's own `48px` rail, users saw two `O` marks and two stacked `48px` icon rails side by side.
2. **Cold WebView sign-in friction.** Opening OAuth 2.1 + PKCE inside an embedded `"workspace-oauth-*"` child WebView forced users to sign in again inside a cold WebView cookie jar rather than reusing existing browser sessions, password managers, or passkeys, and offered no way to copy the sign-in URL to another browser profile. Conversely, workspaces paired via system-browser OAuth or manual `oe_user_` tokens still showed `/login` when opened inside Desktop's inline WebView.

## Decision

1. **True Single-Rail shell.**
   - Desktop's `"workspace-*"` child WebView injects a minimal `initialization_script` that marks `document.documentElement.dataset.oeDesktopEmbed = "1"` before first paint (with a post-load fallback for older servers).
   - `packages/host/src/styles/system.css` hides `.app-rail` when `:root[data-oe-desktop-embed="1"]` is set, expanding `.app-shell` content to 100% width with zero SSR hydration mismatch.
   - Desktop renders the single `48px` rail: the top `O` workspace switcher popover, Desktop-only `Threads`, a scrollable workspace nav (`Home` plus dynamically enabled workspace app modules in web order, followed by host modules `Approvals`, `App Catalog`, `Notifications`, `Audit Log`, and `Team & Access`), and bottom `Settings` (with access to Desktop-native approvals and paired runner views inside Settings).
2. **System-browser OAuth 2.1 + PKCE with copyable link.**
   - `desktop_start_oauth_pairing` keeps the ephemeral `127.0.0.1:0` loopback callback listener, CSPRNG `state`, and S256 PKCE exchange, but opens the authorize URL in the user's system default browser instead of an embedded OAuth child WebView.
   - While awaiting the callback, Desktop hides workspace child WebViews and renders a centered sign-in card with **Open in browser**, **Copy sign-in link**, **Paste token manually**, and **Cancel**.
   - On callback completion, Desktop stores the `oe_user_` token in the OS Keychain (`vault:v1`), syncs the sidecar, and restores focus to the Desktop window.
3. **Server-side Desktop WebView session handoff and enabled-apps discovery.**
   - `packages/core/src/auth/desktop-handoff.ts` adds a Better Auth plugin serving:
     - `GET /api/auth/desktop/apps`: authenticated via `Authorization: Bearer oe_user_...`, returning `{ enabledApps }` for any live member role (`owner`, `editor`, or `viewer`) with `Cache-Control: no-store`.
     - `POST /api/auth/desktop/handoff`: authenticated strictly via an active `oe_user_` Personal AI token (never `oe_agent_` or `oe_run_`), minting a 60-second single-use HMAC-SHA256 handoff token bound to `(organizationId, baseURL, sub, tid, jti, iat, exp)` plus `{ exchangeUrl, expiresInSeconds, enabledApps }`.
     - `GET /api/auth/desktop/handoff`: serves a minimal same-origin HTML trampoline with a per-request CSPRNG CSP nonce (`X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`) that parses `#token=...&next=...` from the fragment, clears the hash via `history.replaceState`, and `POST`s to `/api/auth/desktop/exchange`.
     - `POST /api/auth/desktop/exchange`: enforces exact same-origin `Origin`, verifies HMAC/TTL/`aud`, spends `jti` atomically once in `verification` under an advisory lock, re-verifies both live `memberships` and an active unrevoked/unexpired `personal_mcp_tokens` row, sets a real Better Auth session cookie, and returns `{ redirect }` sanitized to a safe same-origin workspace path.
   - Desktop's Rust host requests handoff tokens directly from the Node sidecar (`workspace_mint_desktop_handoff`, never exposed to `"main"` frontend IPC) and passes the fragment token strictly to the zero-capability `"workspace-*"` child WebView on first attach or after re-pairing. Workspaces running older releases (`404`/`405`) fall back cleanly to loading the workspace URL directly.

## Consequences

- Desktop presents one unified `48px` rail matching the web application's enabled modules per workspace, with `Threads` cleanly integrated at the top.
- Pairing reuses the user's primary browser session and password manager/passkeys, and opening any paired or local workspace inside Desktop signs the inline WebView in automatically with zero second login prompt.
- Zero database migrations are required (`verification` is reused for atomic `jti` consumption), and remote child WebViews remain strictly zero-capability (`permissions: []`).
