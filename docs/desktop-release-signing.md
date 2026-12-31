# OwnEverything Desktop Release & Code Signing Runbook

This guide describes how tagged releases (`vX.Y.Z` or `vX.Y.Z-rc.N`) build, sign, notarize, and publish OwnEverything Desktop installers and auto-updater artifacts through `.github/workflows/release.yml`.

## Overview

- **macOS (`aarch64-apple-darwin` & `x86_64-apple-darwin`):**
  - Built on `macos-15` (Apple Silicon) and `macos-15-intel` (Intel) with `MACOSX_DEPLOYMENT_TARGET=15.0`.
  - Signed inside-out via `apps/desktop/scripts/sign-macos-app.mjs` with Hardened Runtime, secure timestamps, and split entitlements:
    - Nested PostgreSQL 17 executables and shared libraries: Developer ID + Hardened Runtime + timestamp (no entitlements).
    - `Contents/MacOS/node`: Developer ID + Hardened Runtime + `apps/desktop/src-tauri/node-entitlements.plist` (V8 JIT entitlements only; never `keychain-access-groups`).
    - Main app (`Contents/MacOS/owneverything-desktop` + `.app` bundle): Developer ID + Hardened Runtime + ADR 0099 Tier 3 macOS Data Protection Keychain entitlements (`com.apple.application-identifier`, `com.apple.developer.team-identifier`, `keychain-access-groups`) paired with `Contents/embedded.provisionprofile`.
  - Notarized with Apple Notary Service (`xcrun notarytool`) and stapled (`xcrun stapler`) BEFORE creating `.app.tar.gz` and `.app.tar.gz.sig`.
  - Audited end-to-end by `apps/desktop/scripts/audit-macos-app.mjs --tier3 --check-notarized` and smoke-tested on a clean `PATH`.
  - Distributed as `OwnEverything-Desktop-macos-{arm64,x64}.dmg` plus auto-updater `OwnEverything-Desktop-macos-{arm64,x64}.app.tar.gz` and `.sig`.

- **Windows (`x86_64-pc-windows-msvc`):**
  - Gated behind **repository variable** `WINDOWS_SIGNING_ENABLED=true` (Settings → Secrets and variables → Actions → Variables → Repository variables) so macOS releases can ship independently while Windows signing credentials are provisioned.
  - Authenticates to Microsoft Artifact Signing via GitHub OIDC (`azure/login@v2`, zero long-lived Azure client secrets) and signs embedded PostgreSQL binaries, Node 24, the desktop executable, and the NSIS setup installer via `apps/desktop/scripts/sign-windows-artifact.ps1`.
  - Distributed as `OwnEverything-Desktop-windows-x64-setup.exe` and `.exe.sig`.

- **Auto-updater (`tauri-plugin-updater`):**
  - Registered conditionally at startup only when `plugins.updater.pubkey` and an `https://` endpoint are injected by `apps/desktop/scripts/prepare-release-bundle.mjs` (`src-tauri/tauri.release.conf.json`). Keyless dev and PR smoke builds skip plugin initialization cleanly.
  - `publish-release` cryptographically verifies every `.sig` file against `TAURI_UPDATER_PUBKEY` via `apps/desktop/scripts/generate-latest-json.mjs` and publishes `latest.json` and `SHA256SUMS.txt` atomically from a draft GitHub Release.

## GitHub Environment Setup (`desktop-release`)

Create a protected GitHub Environment named `desktop-release` restricted to deployment tag patterns `v*`, and configure a tag protection ruleset on `v*` so only release maintainers can push release tags.

### Required macOS & Updater Secrets (`desktop-release` environment)

| Secret | Description |
| --- | --- |
| `APPLE_CERTIFICATE` | Base64-encoded `.p12` containing the `Developer ID Application` certificate and private key |
| `APPLE_CERTIFICATE_PASSWORD` | Password protecting the `.p12` export |
| `APPLE_SIGNING_IDENTITY` | Exact identity string, e.g. `Developer ID Application: <Org Name> (<TEAM_ID>)` |
| `APPLE_TEAM_ID` | 10-character Apple Developer Team ID |
| `APPLE_PROVISIONING_PROFILE` | Base64-encoded macOS **Developer ID** `.provisionprofile` for explicit App ID `com.owneverything.desktop` (`ProvisionsAllDevices=true`) |
| `APPLE_API_KEY` | App Store Connect API Key ID (preferred for notarization) |
| `APPLE_API_ISSUER` | App Store Connect API Issuer UUID (preferred for notarization) |
| `APPLE_API_KEY_P8` | Contents (or base64) of the `.p8` App Store Connect API private key |
| `APPLE_ID` / `APPLE_PASSWORD` | Alternative notarization credentials (Apple ID email + app-specific password) used only when the API key secrets are omitted |
| `TAURI_SIGNING_PRIVATE_KEY` | Dedicated Ed25519 updater private key generated via `tauri signer generate` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Password protecting `TAURI_SIGNING_PRIVATE_KEY` (empty if unencrypted) |
| `TAURI_UPDATER_PUBKEY` | Public key corresponding to `TAURI_SIGNING_PRIVATE_KEY` |

### Optional Windows Signing Secrets (`desktop-release` environment) & Repository Variable

Set **Repository variable** `WINDOWS_SIGNING_ENABLED=true` (under Settings → Secrets and variables → Actions → Variables → Repository variables) once the following Microsoft Artifact Signing secrets are configured in the `desktop-release` environment:

| Secret | Description |
| --- | --- |
| `AZURE_CLIENT_ID` | Microsoft Entra ID application (client) ID with OIDC federated credential scoped to `repo:<owner>/<repo>:environment:desktop-release` |
| `AZURE_TENANT_ID` | Microsoft Entra ID tenant (directory) ID |
| `AZURE_SUBSCRIPTION_ID` | Azure subscription ID hosting the Artifact Signing account |
| `AZURE_SIGNING_ENDPOINT` | Regional Artifact Signing endpoint URL, e.g. `https://eus.codesigning.azure.net/` |
| `AZURE_SIGNING_ACCOUNT` | Artifact Signing account name |
| `AZURE_SIGNING_CERT_PROFILE` | Public Trust certificate profile name |

## Cutting a Release

1. Update the version in lockstep across all five manifests:
   - `package.json`
   - `apps/desktop/package.json`
   - `apps/desktop/src-tauri/tauri.conf.json`
   - `apps/desktop/src-tauri/Cargo.toml`
   - `apps/desktop/src-tauri/Cargo.lock`
2. Verify lockstep locally:
   ```bash
   node apps/desktop/scripts/verify-release-versions.mjs --tag vX.Y.Z
   ```
3. Merge the version bump to `main`.
4. Tag and push a prerelease dry-run first (e.g. `vX.Y.Z-rc.1`) to test signing, notarization, and installation without moving GitHub's `latest` release pointer.
5. Tag and push the stable release (`vX.Y.Z`) on `main`.
