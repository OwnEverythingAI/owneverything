# 0100. Configurable 30-day sliding workspace browser sessions

- **Status:** Accepted (supersedes the one-day session expiry clause of [ADR 0008](0008-company-authentication-and-web-actions.md))
- **Date:** 2026-12-22

## Context

[ADR 0008](0008-company-authentication-and-web-actions.md) set workspace browser session lifetimes to 24 hours (`expiresIn: 86400`, `updateAge: 3600`). In practice this forces members to re-authenticate almost daily, especially in OwnEverything Desktop where Threads runs over the member's long-lived Personal AI Token (`oe_user_`) and does not touch the embedded WebView's Better Auth session cookie while working in Threads. Because Desktop intentionally prohibits minting browser sessions from `oe_user_` tokens ([ADR 0093](0093-desktop-inline-webview-and-oauth-pairing.md)), any 24-hour gap between opening inline WebView pages signs the member out.

At the same time, workspace sessions are already database-backed with `cookieCache: { enabled: false }`: revoking membership, changing roles, binding OIDC, or resetting passwords immediately invalidates active sessions on the next request regardless of cookie lifetime.

## Options considered

1. **Keep the 24-hour session lifetime and allow `oe_user_` tokens to mint browser sessions.** Weakens the ADR 0093 security boundary between API tokens and browser sessions.
2. **Increase the default sliding browser session lifetime to 30 days and make it operator-configurable via `OWNEVERYTHING_SESSION_TTL_SECONDS`.** Eliminates daily re-login in both browsers and the Desktop WebView while preserving live DB revocation checks, the ADR 0093 API-token/browser boundary, and strict enterprise shortening when desired.

## Decision

We adopt **Option 2**, superseding ADR 0008's one-day session expiry clause:

- Workspace Better Auth browser sessions default to a **30-day sliding window** (`DEFAULT_SESSION_TTL_SECONDS = 2_592_000`) renewed at most once every 24 hours (`DEFAULT_SESSION_UPDATE_AGE_SECONDS = 86_400`) while used.
- Operators may configure `OWNEVERYTHING_SESSION_TTL_SECONDS` (`AuthConfig.sessionTtlSeconds`) to any integer between **15 minutes** (`900`) and **90 days** (`7_776_000`); invalid or out-of-range values fail closed at startup.
- `updateAge` automatically scales to `min(86_400, max(60, floor(expiresIn / 4)))` so shorter configured lifetimes continue to renew smoothly.
- `cookieCache` remains disabled (`{ enabled: false }`) so session revocation, role changes, password resets, and membership removal remain immediately authoritative.

## Consequences

- Members stay signed in across normal workdays, weekends, and Desktop Threads usage without weakening the API-token / browser-session boundary.
- Security-sensitive deployments can still enforce shorter session windows (for example 8 or 24 hours) via `OWNEVERYTHING_SESSION_TTL_SECONDS` without modifying code.
- Existing sessions issued before upgrade retain their stored expiry timestamp until renewed or replaced on next sign-in.
