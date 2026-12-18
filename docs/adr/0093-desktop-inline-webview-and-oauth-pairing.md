# 0093. Desktop single-window inline workspace WebView and OAuth pairing

- **Status:** Accepted
- **Date:** 2026-12-18
- **Extends:** ADR 0090 (Desktop multi-thread host and durable store), ADR 0091 (Desktop semantic MCP gateway and execution policy), ADR 0092 (Desktop capability profiles and code environment boundary)
- **Context:** ADR 0088 (Hosting-console sign-in and billing link)

## Context

Under ADR 0090 Decision 8, `apps/desktop` rendered paired and local workspace web surfaces in separate `"workspace-*"` popup windows with `on_navigation` strictly pinned to the paired workspace origin. While that provided simple separation, dogfooding revealed two usability and authentication blockers:

1. **Fragmented multi-window workflow.** Opening a workspace module or clicking a record chip in a thread launched a separate browser window rather than keeping the workspace web application inside the primary Desktop shell, forcing users to manage multiple windows and duplicating module navigation in the Desktop rail.
2. **Broken SSO and manual token friction.** Pinning `"workspace-*"` `on_navigation` solely to `paired_origin` blocked hosting-console sign-in (ADR 0088, `<console>/open?workspace=<host>`) and upstream company OIDC redirects when signing in inside the WebView. At the same time, pairing a cloud workspace required manually generating and pasting an `oe_user_` Personal AI token into Desktop, and then signing in a second time inside the workspace WebView.

Additionally, inspecting Tauri v2 (`2.13.0`) and `wry` (`0.58.2`) multi-webview internals established four platform constraints that govern inline embedding:
- Capabilities that specify `"windows": ["main"]` apply to *all* webviews attached to the `"main"` window (`RuntimeAuthority::resolve_access`), bypassing per-webview isolation unless capabilities target `"webviews"` instead.
- Once a child webview is attached to `"main"`, `Window::is_webview_window()` returns `false` even for `"main"` itself, causing `tauri::WebviewWindow<R>` command extractors and `app.get_webview_window("main")` lookups to fail.
- Native child WebViews added via `Window::add_child` always composite above the `"main"` WebView's DOM across macOS, Windows, and Linux.
- `wry` routes subframe navigations as well as top-level navigations through `on_navigation`.

## Options considered

1. **Keep separate `"workspace-*"` popup windows and add a custom OAuth popup flow.** Preserves single-webview `"main"`, but leaves Desktop fragmented across windows and still requires two separate surfaces for threads and workspace modules.
2. **Render workspace WebViews inline inside `"main"` via `Window::add_child`, isolate by webview label, scope sign-in navigation via a top-level state machine, and pair via one-click OAuth 2.1 + PKCE (chosen).** Delivers a single-window cockpit mirroring the web application while preserving strict capability isolation and requiring zero server changes on existing workspaces.

## Decision

Option 2.

1. **Single-window multi-webview shell ("Option A").**
   - Separate `"workspace-*"` popup windows are replaced by inline child WebViews attached to `"main"` via Tauri v2 `Window::add_child` (`tauri` `"unstable"` feature), positioned inside the `App` viewport (`x >= 48px`) and sized deterministically via `set_bounds` from `ResizeObserver` measurements.
   - Desktop's slim `48px` left rail presents the `O` workspace switcher popover at the top followed by `Threads`, `App`, `Approvals`, `Automations`, and `Settings`. Switching between `Threads` and `App` hides or shows the workspace child WebView (`wv.hide()` / `wv.show()`) without reloading or losing scroll/form state. Clicking a record chip in `ThreadCanvas` or `ContextRail` deep-links straight into the inline `App` WebView at that record.
   - Because native child WebViews render above `"main"` DOM overlays, a single top-level controller in `"main"` deterministically hides active workspace and OAuth child WebViews whenever a modal, command palette, workspace popover, or non-`App` view is active.
2. **Multi-webview capability boundary and `Webview<R>` enforcement.**
   - `capabilities/cockpit.json` grants privileges exclusively via `"webviews": ["main"]` (omitting `"windows"`), and `capabilities/workspace-remote.json` binds `"webviews": ["workspace-*"]` with `"permissions": []` so remote or local workspace pages can never invoke privileged `desktop_*` commands.
   - All `#[tauri::command]` handlers and `assert_main_cockpit_caller` accept `tauri::Webview<R>` (never `tauri::WebviewWindow<R>`) and verify `webview.label() == "main"` plus a trusted local/dev origin; window-level lookups use `app.get_window("main")` (`tauri::Window<R>`) and child lookups use `app.get_webview(&label)`.
   - Child WebViews intercept `on_new_window`, navigating same-origin links in-place and routing other valid external `https://` links to the OS browser while always returning `NewWindowResponse::Deny`.
3. **Scoped sign-in navigation state machine.**
   - Steady-state child WebView navigation remains strictly pinned to `paired_origin` (`scheme + host + effective port`), rejecting embedded credentials and non-HTTP(S) schemes (`tauri://`, `file://`, `javascript:`, `data:`, `blob:`, `about:`).
   - Temporary HTTPS sign-in hops to the workspace's hosting console (`https://cloud.owneverything.ai` or a discovered/persisted HTTPS `console_origin`), discovered company OIDC origin (`oidc_origin`), or standard federated IdPs are permitted **only** while `auth_in_progress` is active (triggered by `/login`, `/api/auth/`, `/api/mcp/oauth/`, or an active OAuth pairing flow).
   - Completion of `auth_in_progress` and OAuth auto-resume are anchored exclusively to top-level `on_page_load` (`PageLoadEvent::Finished`) when landing back on `paired_origin` outside auth routes, preventing subframe loads from prematurely clearing or resetting navigation policy while still blocking disallowed third-party subframes in `on_navigation`.
   - Discovered `console_origin` and `oidc_origin` values are persisted per paired workspace so `App` retains sign-in routing across restarts when a session expires.
4. **One-click OAuth 2.1 + PKCE desktop pairing.**
   - Desktop pairs workspaces using their existing `/api/mcp/oauth/register`, `/api/mcp/oauth/authorize`, and `/api/mcp/oauth/token` endpoints with an ephemeral `127.0.0.1:0` loopback callback listener, CSPRNG `state` (constant-time verified) and S256 PKCE `code_verifier`/`code_challenge`, and an embedded `"workspace-oauth-*"` child WebView sharing the application's WebView data store.
   - HTTP registration (`POST /api/mcp/oauth/register`), best-effort `/login` console/OIDC discovery, and authorization-code exchange (`POST /api/mcp/oauth/token`) run in the Node sidecar (`redirect: "manual"`, rejecting `3xx` redirects on registration and token endpoints), never in `"main"` frontend JS.
   - When a hosting-console or SSO hop drops the `returnTo` query parameter and returns the WebView to `<origin>/` with a valid session cookie, Rust's top-level `on_page_load` handler automatically resumes navigation to `/api/mcp/oauth/authorize?...` once so the user reaches one-click consent immediately.
   - Completing authorization exchanges the code for an `oe_user_` Personal AI token stored exclusively in the OS Keychain (`vault:v1`), deduplicates workspace records by normalized origin, and transitions cleanly into the authenticated inline `App` view in a single flow. Manual `oe_user_` token paste remains available under a collapsed `"Advanced"` toggle.

## Consequences

- Signing into a workspace establishes both the embedded web session cookie and the Keychain-stored `oe_user_` token in one flow with zero server changes required on existing deployments.
- Desktop operates as a cohesive single-window cockpit without exposing `desktop_*` IPC commands to remote workspace content or child WebViews.
- `tauri` `"unstable"` multi-webview behavior and `wry` navigation/page-load callbacks remain coupled to the tested Tauri v2 capability and `Webview<R>` contracts, requiring capability-audit and multi-webview IPC isolation tests on upgrades.
- Child WebView Z-order requires all `"main"` overlays that overlap the `App` viewport to coordinate through the single top-level visibility controller rather than toggling child WebViews independently.
