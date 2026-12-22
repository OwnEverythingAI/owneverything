# 0099. Desktop secret storage tiers and provider CLI keychain isolation

- **Status:** Accepted (amends narrow clauses of [ADR 0090](0090-desktop-multi-thread-host-and-durable-store.md), [ADR 0091](0091-desktop-semantic-mcp-gateway-and-execution-policy.md), [ADR 0092](0092-desktop-capability-profiles-and-code-environment-boundary.md), [ADR 0093](0093-desktop-inline-webview-and-oauth-pairing.md), and [ADR 0094](0094-desktop-single-rail-browser-oauth-and-session-handoff.md))
- **Date:** 2026-12-22

## Context

OwnEverything Desktop users on macOS encountered two distinct classes of alarming OS Keychain dialogs:

1. **Provider CLI subprocess isolation triggered `"Keychain Not Found"` modals.** To confine provider CLIs (`agy`, `gemini`, `claude`, `codex`) under [ADR 0092](0092-desktop-capability-profiles-and-code-environment-boundary.md), Desktop previously spawned provider processes with `HOME` pointed at a fresh empty directory. On macOS, `Security.framework` derives the default login keychain path from `HOME/Library/Keychains/`. When a CLI invoked `/usr/bin/security` or macOS Keychain APIs to read or refresh OAuth credentials (for example `agy` reading `antigravity`, `claude` reading hashed `Claude Code-credentials-*` entries, or `codex` touching its MCP OAuth keychain store), macOS presented a modal `"Keychain Not Found — A keychain cannot be found to store '…' [Cancel] [Reset To Defaults]"` dialog. In addition, startup unconditionally invoked `provider.usage("agy")` and unscoped `provider.listModels()` / `provider.probe()`, launching inactive CLIs even when the user worked exclusively with another provider.
2. **Legacy Login Keychain ACLs prompted repeatedly on unsigned, ad-hoc, and development builds.** The `keyring` crate stores items in the legacy file-based macOS Login Keychain (`login.keychain-db`), whose ACL is bound to the binary's code-signing designated requirement. Every rebuild of a debug, local, or unsigned release binary invalidated that ACL and prompted the user for their macOS login password on startup or secret access.

## Options considered

1. **Keep fake `HOME` isolation and legacy Login Keychain everywhere.** Fails on macOS: provider CLIs keep triggering `"Keychain Not Found"`, and unsigned/dev builds keep triggering Login Keychain password modals.
2. **Always store Desktop secrets in a `0600` local file on macOS across all builds.** Eliminates Keychain modals on every build, but materially downgrades security for signed release builds: any same-user process — including `code-execution` agents spawned by Desktop — can read a `0600` file directly, bypassing the [ADR 0091](0091-desktop-semantic-mcp-gateway-and-execution-policy.md) credential boundary.
3. **Provider-native macOS CLI isolation + lazy startup discovery + 3-tier macOS Desktop secret storage with explicit legacy recovery.** Eliminates provider `"Keychain Not Found"` dialogs and dev/unsigned Keychain prompts while preserving OS-enforced Keychain ACL isolation for signed release builds, preventing silent downgrades, and keeping existing Local Mode data safe.

## Decision

We adopt **Option 3**, amending narrow clauses of ADRs 0090, 0091, 0092, 0093, and 0094 as follows:

### Part A — Provider CLI macOS isolation and startup hygiene (amends ADR 0092)

On macOS (`darwin`), we supersede ADR 0092's requirement of a synthetic empty `HOME` directory for provider CLIs whose authenticators rely on the user's Login Keychain, replacing it with provider-native isolation while retaining full `HOME` isolation on Linux and other non-macOS platforms:

| Provider | macOS (`darwin`) strategy | Non-macOS strategy | Notes |
| --- | --- | --- | --- |
| `agy` (Antigravity ACP) | Keep real `HOME` (so `/usr/bin/security` resolves `~/Library/Keychains/login.keychain-db`); pass absolute `--gemini-dir <isolatedHome>/.gemini --app-data-dir antigravity-cli --include-default-customizations=false`; isolate `XDG_*` under `<isolatedHome>`. | Keep isolated `HOME` plus the same `--gemini-dir` and customization flags. | `--sandbox` enforces terminal restrictions only, not ambient filesystem confinement. Verified on `agy 1.6.2` via before/after `security dump-keychain` diff, worker log audit, and ACP `available_commands_update` (built-in commands only; zero `~/.agents/skills/*`, zero user MCP/plugin leakage). **Must be re-verified whenever `MIN_AGY_SEMVER` is bumped.** |
| `gemini` (Gemini CLI ACP & runner) | Keep real `HOME`; isolate `GEMINI_CLI_HOME` + `XDG_*` under `<isolatedHome>`; set `GEMINI_FORCE_FILE_STORAGE="true"`. | Keep isolated `HOME` + `GEMINI_CLI_HOME` + `GEMINI_FORCE_FILE_STORAGE="true"`. | `business` profile remains unsupported in both interactive and unattended runner execution (rejected fail-closed with `ENVIRONMENT_SCOPE_VIOLATION`). |
| `codex` (Codex CLI & runner) | Always isolate `CODEX_HOME` with copied `auth.json` and root-level `cli_auth_credentials_store = "file"` and `mcp_oauth_credentials_store = "file"` in `config.toml` (plus matching `-c` flags in unattended runner). Isolate `HOME` only for `business` and `folder-read` profiles so `code-execution` retains git/ssh/toolchain access. | Same. | Unattended runner uses `OWNEVERYTHING_RUN_TOKEN` consistently in both `config.toml` and `-c` overrides. |
| `claude` (Claude Code SDK & runner) | Keep real `HOME`, `USER`, `LOGNAME` and omit `CLAUDE_CONFIG_DIR` (preventing hashed `Claude Code-credentials-<hash>` keychain sprawl); isolate `XDG_*`; enforce `--setting-sources ""`, `--strict-mcp-config` (unconditionally in confined runs, with an empty `{ "mcpServers": {} }` config when no gateway MCP is attached), and `--restricted` during model discovery inside a stable empty `<appDataDir>/discovery/claude-cwd`. | Keep isolated `HOME` + `CLAUDE_CONFIG_DIR` + sanitized copy of `.claude.json` + `.credentials.json`. | Unconditional `--strict-mcp-config` prevents `~/.claude.json` user MCP leakage in confined runs without a gateway session. |

**Startup hygiene:**
- `cockpitStore.initialize()` never invokes `provider.usage("agy")` automatically and never probes or discovers inactive CLI providers (`agy`, `gemini`, `claude`, `codex`) at startup.
- Startup hydrates `providerOverrides` from `provider.list` (pure metadata, zero subprocesses) and discovers models only for non-CLI providers (`byok`, `fake`) plus the single active composer provider. Switching providers lazily discovers on demand; BYOK credential mutations refresh only `"byok"`.

### Part B — Three-tier macOS Desktop secret storage and recovery (amends ADRs 0090, 0091, 0093, 0094)

1. **Three-tier macOS backend selection** (inspected via `SecCodeCopySelf` / `SecCodeCopyStaticCode` / `SecCodeCopySigningInformation`; inspection failures in release builds fail closed):
   - **Tier 1 — Debug, test, unsigned, and ad-hoc macOS builds (`local_file`):** Stores the single-item JSON vault at `<app_data_dir>/secrets.v1.json` (never under `std::env::temp_dir()`) with owner-only `0600` permissions, directory `0700`, Unix descriptor checks (`O_NOFOLLOW`, `fstat` owner UID, regular file, `nlink == 1`, `<= 1 MiB`), and atomic temp-file + `sync_all` + `rename` + parent-dir `fsync`. Both debug and unsigned release builds share `secrets.v1.json` so dev-initialized Local Mode clusters are not stranded across build switches.
   - **Tier 2 — Developer-ID signed macOS releases without an embedded provisioning profile (`os_keychain`):** Uses a versioned signed-era OS Keychain service (`com.owneverything.desktop.v2`, `allow_legacy_per_key_migration = false`). Preserves OS Keychain ACL protection against same-user `code-execution` subprocesses and avoids rebuild re-prompts while ensuring startup never touches unsigned-era `com.owneverything.desktop` items.
   - **Tier 3 — Developer-ID signed macOS releases with an embedded provisioning profile and exact `<TEAM_ID>.com.owneverything.desktop` `keychain-access-groups` entitlement (`data_protection_keychain`):** Uses macOS Data Protection Keychain (`kSecUseDataProtectionKeychain = true`, `kSecAttrSynchronizable = false`, `kSecAttrAccessibleAfterFirstUnlock`, `kSecUseAuthenticationUIFail`, service `com.owneverything.desktop.v2`, explicit `kSecAttrAccessGroup`).
   - **Future Tier 2 -> Tier 3 upgrade:** Once provisioned builds ship with the same Apple Team ID, signed releases can read their own `com.owneverything.desktop.v2` items silently and migrate them automatically to Data Protection Keychain.
   - **Windows and Linux:** Unchanged; continue using OS Credential Manager / Secret Service fail-closed.
2. **Anti-downgrade backend pin & upward migration durability:**
   - The active backend is pinned in `paired-desktop.json` (`secretStorageBackend`) using atomic temp-file + `sync_all` + `rename` + parent-dir `fsync`. Malformed or unreadable `paired-desktop.json` fails closed and is never overwritten with defaults.
   - Moving from `local_file` to a signed Keychain backend silently migrates `secrets.v1.json`, verifies via an uncached Keychain read, persists the backend pin in `paired-desktop.json`, and **only after the pin write succeeds** unlinks `secrets.v1.json`. Divergent vaults fail closed as `recovery_required`.
   - Once pinned to `os_keychain` or `data_protection_keychain`, an unsigned/unentitled build or transient Keychain error (`errSecNotAvailable`, `errSecInteractionNotAllowed`) never silently falls back to `local_file`.
3. **Non-orphaning `local_installation_id` and fallible PG cluster inspection:**
   - Non-secret `local_installation_id` moves from secret storage to `paired-desktop.json`, resolved once at startup: reuse valid config UUID, else copy valid UUID from active vault, else **defer (`None`)** whenever prior-install evidence exists (any PG cluster version under `data_dir` via unified fallible `inspect_pg_cluster_state`, or existing `threads.db`) or secret storage is unavailable, else mint a fresh UUIDv4.
   - At Local Mode start, if the cluster is `Absent` and `local_installation_id` is still deferred (e.g. a cloud-only install starting Local Mode for the first time), Desktop mints and persists a UUIDv4 before launching the sidecar so bindings never fall back to `"local"`. If the cluster is `Initialized` and the ID or Local Mode secret trio is missing, startup fails closed as `recovery_required`.
4. **Explicit read-only legacy Keychain importer and recovery escape hatch:**
   - `desktop_import_legacy_keychain_secrets` (allowed on all macOS backends) reads legacy `com.owneverything.desktop` items read-only (consolidated `vault:v1` first, then explicitly enumerated legacy keys to rescue partially migrated installs), validates key namespaces and a coherent Local Mode secret trio, atomically merges under the vault mutex, verifies via uncached read-back, restores a deferred `local_installation_id` in `paired-desktop.json`, and never deletes legacy Keychain entries.
   - `desktop_reset_secret_storage_recovery(confirm: true)` provides an explicit, confirmed escape hatch to clear a stuck backend pin (and mint a fresh installation ID when no PG cluster exists) without ever deleting PostgreSQL data on disk.
5. **Honest UI disclosure:**
   - `LocalModeStatus` reports `secretStorageBackend`, `secretStorageState`, and `secretStorageMessage`.
   - UI surfaces display the exact active backend (`macOS Data Protection Keychain`, `OS Keychain`, or `Local secret vault (0600, dev/unsigned)`), explain the same-user trust boundary on `local_file`, never display `"Will Provision"` when an initialized cluster is missing keys, and never promise a single legacy password prompt during import.

## Consequences

- **Zero unprompted Keychain dialogs:** Users running debug, unsigned, or signed macOS builds no longer see `"Keychain Not Found"` modals from provider CLIs or repeated Login Keychain password prompts on rebuilds or startup.
- **Same-user trust boundary for unsigned/dev builds:** A `0600` file protects against other local Unix users, not against same-user processes (including `code-execution` agents). Production macOS releases must therefore be Developer-ID signed (Tier 2) and, when provisioned, entitled for Data Protection Keychain (Tier 3).
- **Maintenance commitments:**
  - Re-run the `agy` isolation verification (keychain before/after diff + `available_commands_update` skills check + worker log audit) whenever `MIN_AGY_SEMVER` is bumped.
  - Keep `inspect_pg_cluster_state` as the single fallible source of truth for cluster initialization checks across startup, status, and recovery.
  - Keep `paired-desktop.json` writes atomic and fail-closed on parse errors.
