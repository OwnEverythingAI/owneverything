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
   - Desktop's `"workspace-*"` child WebView injects a minimal `initialization_script` that marks `document.documentElement.dataset.oeDesktopEmbed = "1"` before first paint. Older servers that do not recognize `data-oe-desktop-embed` retain their own web rail so non-starter modules and custom apps remain accessible.
   - `packages/host/src/styles/system.css` hides `.app-rail` when `:root[data-oe-desktop-embed="1"]` is set, expanding `.app-shell` content to 100% width with zero SSR hydration mismatch.
   - Desktop renders the single `48px` rail: the top `O` workspace switcher popover, Desktop-only `Threads`, a scrollable workspace nav (`Home` plus dynamically enabled built-in and custom workspace modules in web order, followed by host modules `Approvals`, `App Catalog`, `Notifications`, `Audit Log`, and `Team & Access`), and bottom `Settings` (with access to Desktop-native approvals and paired runner views inside Settings). Active app module state is tracked per workspace.
2. **System-browser OAuth 2.1 + PKCE with copyable link and hosted-console continuation.**
   - `desktop_start_oauth_pairing` keeps the ephemeral `127.0.0.1:0` loopback callback listener, CSPRNG `state`, and S256 PKCE exchange, but opens the authorize URL in the user's system default browser instead of an embedded OAuth child WebView.
   - When `/api/mcp/oauth/authorize` redirects an unauthenticated user to `/login?returnTo=...`, the server sets a 10-minute HMAC-signed `HttpOnly; SameSite=Lax` cookie (`oe_oauth_return_to`) scoped to `/api/auth/console/sign-in` so hosted-console sign-in redirects back to the OAuth consent page automatically.
   - While awaiting the callback, Desktop hides workspace child WebViews and renders a centered sign-in card with **Open in browser**, **Copy sign-in link**, **Paste token manually**, and **Cancel** (and **Retry sign-in** on failure, never retaining a stale authorize URL).
   - On callback completion, Desktop claims the flow atomically before persisting credentials, rotates the pairing's isolated WebView `profile_identifier` (`data_directory` on Linux) and clears any open child WebView's browsing data (preventing cross-account cookie reuse), stores the `oe_user_` token in the OS Keychain (`vault:v1`), syncs the sidecar, and restores focus to the Desktop window.
3. **Consent-gated, Login-CSRF-proof Desktop WebView session handoff and enabled-apps discovery.**
   - Preserving ADR 0062, Personal AI tokens (`oe_user_`) can **never** directly mint browser sessions. Instead, `/.well-known/oauth-authorization-server` advertises `scopes_supported: ["mcp", "desktop_session"]`, and Desktop negotiates `desktop_session` only with servers that advertise it (falling back cleanly to `scope=mcp` on legacy servers). The OAuth consent page returns `X-Frame-Options: DENY` and `Content-Security-Policy: ... frame-ancestors 'none'` and explicitly discloses that approving `desktop_session` grants full browser access inside the Desktop WebView.
   - Consented scopes are cryptographically bound into the authorization code (`oeac1.<random>.<payload>.<hmac>`) while `sha256(code)` is persisted in PostgreSQL, so multi-process/restarted workers preserve `desktop_session` without in-memory state or a database migration.
   - During `POST /api/mcp/oauth/token`, Desktop supplies a SHA-256 base64url `desktop_handoff_challenge` derived from a Desktop-held CSPRNG `webview_verifier`. Only when the consented grant includes `desktop_session` on a loopback `redirect_uri` does the server include a 60-second single-use HMAC-SHA256 `desktop_handoff_token` bound to `(organizationId, baseURL, sub, tid, jti, ch, iat, exp)` plus `desktop_handoff_exchange_url`.
   - `packages/core/src/auth/desktop-handoff.ts` adds a Better Auth plugin serving:
     - `GET /api/auth/desktop/apps`: authenticated via `Authorization: Bearer oe_user_...`, returning `{ enabledApps, customModules }` for any live member role (`owner`, `editor`, or `viewer`) with `Cache-Control: no-store`.
     - `GET /api/auth/desktop/handoff`: serves a minimal same-origin HTML trampoline with a per-request CSPRNG CSP nonce (`X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`). It does **not** auto-submit in regular browsers; instead it exposes a one-shot `window.__oeCompleteDesktopHandoff(verifier)` hook that clears `#token=...&next=...` via `history.replaceState` and `POST`s `{ token, verifier, next }` to `/api/auth/desktop/exchange`.
     - `POST /api/auth/desktop/exchange`: enforces exact same-origin `Origin`, verifies HMAC/`aud`/`ch == SHA256_base64url(verifier)` in constant time, acquires a PostgreSQL transaction advisory lock, re-checks token expiry inside the lock, atomically spends `jti` once in `verification`, re-verifies both live `memberships` and an active unrevoked/unexpired `personal_mcp_tokens` row, sets a real Better Auth session cookie, and returns a canonically validated same-origin `{ redirect }`.
   - Desktop's Rust host stages the pending handoff synchronously on first inline child WebView attach and delivers the `webview_verifier` once via `wv.eval(...)` only when `PageLoadEvent::Finished` lands on the exact paired origin's `/api/auth/desktop/handoff` path. Older servers or manual `oe_user_` pairings skip handoff cleanly and load the workspace URL directly.

## Consequences

- Desktop presents one unified `48px` rail matching the web application's enabled built-in and custom modules per workspace, with `Threads` cleanly integrated at the top.
- Pairing reuses the user's primary browser session and password manager/passkeys, preserves OAuth return across hosted-console sign-in, and opens the Desktop WebView already signed in only after explicit human consent to `desktop_session`.
- Arbitrary `oe_user_` tokens cannot escalate into browser sessions, regular browsers cannot be tricked into Login CSRF via `/api/auth/desktop/handoff`, zero database migrations are required, and remote child WebViews remain strictly zero-capability (`permissions: []`).
