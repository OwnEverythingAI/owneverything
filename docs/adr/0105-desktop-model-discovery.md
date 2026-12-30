# 0105 Desktop model discovery

Accepted. Supersedes the startup discovery rules in [ADR 0099](0099-desktop-secret-storage-and-provider-cli-keychain-isolation.md#decision) Part A.

## Context

A provider tab previews models before committing a composer selection. Discovering only the selected CLI left other tabs showing old built-in options until the user chose a model or refreshed Settings.

## Decision

After startup metadata loads, Desktop queues provider-specific catalog requests with the active provider first. Up to two background requests run concurrently. Opening the picker or previewing a tab prioritizes that provider without changing the composer. The sidecar shares in-flight requests and applies its normal cache lifetime. Manual refresh still bypasses that lifetime.

The sidecar saves successful CLI model lists and reasoning choices under the app data discovery directory. On restart, it validates each snapshot against the configured binary override and displays it as stale while fetching current data. A failed refresh keeps the last successful list with the latest health information. Snapshots exclude account status, credentials, error messages and BYOK providers. Claude labels use version information while retaining the CLI selection identifiers.

## Consequences

Installed inactive CLIs can start during background discovery and may access their normal credential stores. ADR 0099's provider-specific isolation remains in force. Startup does not request usage or send prompts. BYOK credential changes continue to refresh only BYOK. Cached models can briefly reflect a previous account until discovery completes.
