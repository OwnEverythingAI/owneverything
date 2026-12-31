# 0105 Desktop model discovery

Accepted. Extends [ADR 0099](0099-desktop-secret-storage-and-provider-cli-keychain-isolation.md#decision) Part A without relaxing its lazy CLI startup hygiene.

## Context

A provider tab previews models before committing a composer selection. Discovering only the selected CLI without persisted catalogs or preview-triggered refreshes left other tabs showing stale built-in fallbacks until the user committed a model or manually refreshed Settings.

## Decision

Desktop keeps ADR 0099's startup hygiene: after startup metadata loads, it queues catalog discovery only for the active provider (first) and non-CLI providers (such as BYOK), never spawning inactive external CLIs unprompted at boot.

The sidecar persists successful CLI model lists and reasoning choices under the app data discovery directory. On restart, it validates each snapshot against the configured binary override and returns it synchronously from `provider.list` as stale so every provider tab shows its last known catalog immediately without launching inactive CLIs.

Opening the model picker or previewing a provider tab schedules a quiet background catalog refresh for that provider without changing the composer selection or toggling Settings' manual refresh busy state. Background refreshes are bounded to two concurrent requests and prioritize the visible tab. The sidecar shares in-flight requests and applies its cache lifetime; manual refresh still bypasses that lifetime while keeping the last known catalog intact while refreshing. A failed refresh keeps the last successful list with the latest health and readiness information. Snapshots exclude account status, credentials, error messages, and BYOK providers. Claude labels surface version and 1M context information while retaining CLI selection aliases.

## Consequences

Inactive CLIs are never launched during app startup, avoiding unnecessary cold starts and unprompted OS credential prompts. On a fresh machine with no saved snapshot yet, the first preview of an inactive provider tab briefly displays built-in fallback models until the background preview refresh completes and updates the open picker in place; subsequent launches display the saved snapshot immediately and revalidate quietly when previewed. Startup still does not request usage or send prompts, and BYOK credential changes continue to refresh only BYOK. Cached models can briefly reflect a previous account until revalidation completes.
