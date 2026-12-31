use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use keyring::{Entry, Error as KeyringError};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{Ordering, compiler_fence};
use std::sync::{Arc, Mutex};

pub const BUNDLE_IDENTIFIER: &str = "com.owneverything.desktop";
pub const LEGACY_SERVICE_NAME: &str = "com.owneverything.desktop";
#[cfg(target_os = "macos")]
pub const SIGNED_SERVICE_NAME: &str = "com.owneverything.desktop.v2";
pub const VAULT_ENTRY_KEY: &str = "vault:v1";
const VAULT_SCHEMA_VERSION: u32 = 1;
pub const LOCAL_FILE_VAULT_FILENAME: &str = "secrets.v1.json";
const MAX_FILE_VAULT_BYTES: u64 = 1024 * 1024;

pub const LOCAL_PG17_PASSWORD_KEY: &str = "local:pg17:password";
pub const LOCAL_AUTH_SECRET_KEY: &str = "local:auth_secret";
pub const LOCAL_AGENT_ENCRYPTION_KEY: &str = "local:agent_encryption_key";
pub const LOCAL_INSTALLATION_ID_KEY: &str = "local:installation_id";
pub const LOCAL_PERSONAL_TOKEN_KEY: &str = "local:personal_token";
pub const LOCAL_OWNER_EMAIL_KEY: &str = "local:owner_email";
pub const LOCAL_OWNER_PASSWORD_KEY: &str = "local:owner_password";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretStorageBackendKind {
    DataProtectionKeychain,
    OsKeychain,
    LocalFile,
}

impl SecretStorageBackendKind {
    pub fn display_label(self) -> &'static str {
        match self {
            Self::DataProtectionKeychain => "macOS Data Protection Keychain",
            Self::OsKeychain => "OS Keychain",
            Self::LocalFile => "local secret vault (0600)",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretStorageState {
    Ready,
    Empty,
    RecoveryRequired,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyImportResult {
    pub imported_keys: usize,
    pub skipped_existing: usize,
    pub has_local_secrets: bool,
    pub imported_installation_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeStats {
    pub imported_keys: usize,
    pub skipped_existing: usize,
    pub has_local_secrets: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MacOsSigningInfo {
    pub has_valid_team_id: bool,
    pub is_adhoc: bool,
    pub team_id: Option<String>,
    pub dp_access_group: Option<String>,
    pub inspection_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MacOsBackendDecision {
    SelectFileVault,
    SelectSignedOsKeychain,
    SelectDataProtectionKeychain { access_group: String },
    FailClosed {
        backend: SecretStorageBackendKind,
        state: SecretStorageState,
        reason: String,
    },
}

/// Pure, testable backend selection policy for macOS (ADR 0099).
///
/// - Debug / test builds always use the local file vault so local development never
///   triggers legacy macOS Login Keychain password prompts.
/// - Signed release builds with the exact `<TEAM_ID>.com.owneverything.desktop`
///   Data Protection entitlement use Data Protection Keychain.
/// - Developer-ID-signed release builds without the provisioning profile entitlement
///   use the versioned signed-era OS Keychain (`com.owneverything.desktop.v2`) unless
///   this installation is already pinned to Data Protection Keychain (fail closed).
/// - Unsigned or ad-hoc release builds use the local file vault unless this installation
///   is already pinned to a Keychain backend (fail closed against silent downgrade).
/// - Signing inspection failures in release builds fail closed.
pub fn decide_macos_backend(
    is_debug: bool,
    pinned_backend: Option<SecretStorageBackendKind>,
    signing: &MacOsSigningInfo,
) -> MacOsBackendDecision {
    if is_debug {
        return MacOsBackendDecision::SelectFileVault;
    }

    if let Some(err) = &signing.inspection_error {
        return MacOsBackendDecision::FailClosed {
            backend: pinned_backend.unwrap_or(SecretStorageBackendKind::OsKeychain),
            state: SecretStorageState::Unavailable,
            reason: format!("Unable to verify macOS code signature for secret storage: {err}"),
        };
    }

    if signing.has_valid_team_id && !signing.is_adhoc {
        if let Some(group) = &signing.dp_access_group {
            return MacOsBackendDecision::SelectDataProtectionKeychain {
                access_group: group.clone(),
            };
        }
        if pinned_backend == Some(SecretStorageBackendKind::DataProtectionKeychain) {
            return MacOsBackendDecision::FailClosed {
                backend: SecretStorageBackendKind::DataProtectionKeychain,
                state: SecretStorageState::RecoveryRequired,
                reason: "This installation previously stored secrets in the macOS Data Protection Keychain, but the current build lacks the required keychain access group entitlement. Reinstall the entitled release or reset secret storage recovery.".to_string(),
            };
        }
        return MacOsBackendDecision::SelectSignedOsKeychain;
    }

    match pinned_backend {
        Some(SecretStorageBackendKind::DataProtectionKeychain) => {
            MacOsBackendDecision::FailClosed {
                backend: SecretStorageBackendKind::DataProtectionKeychain,
                state: SecretStorageState::RecoveryRequired,
                reason: "This installation previously stored secrets in the macOS Data Protection Keychain, but the current build is unsigned or ad-hoc signed. Install a signed release or explicitly reset secret storage recovery.".to_string(),
            }
        }
        Some(SecretStorageBackendKind::OsKeychain) => MacOsBackendDecision::FailClosed {
            backend: SecretStorageBackendKind::OsKeychain,
            state: SecretStorageState::RecoveryRequired,
            reason: "This installation previously stored secrets in the macOS Keychain, but the current build is unsigned or ad-hoc signed. Install a signed release or explicitly reset secret storage recovery.".to_string(),
        },
        Some(SecretStorageBackendKind::LocalFile) | None => {
            MacOsBackendDecision::SelectFileVault
        }
    }
}

pub fn validate_paired_workspace_id(workspace_id: &str) -> Result<(), String> {
    if workspace_id.is_empty() || workspace_id.len() > 128 {
        return Err("Workspace ID must be 1..=128 characters".to_string());
    }
    if workspace_id.starts_with("local:")
        || workspace_id.starts_with("paired:")
        || workspace_id.starts_with("byok:")
        || workspace_id.starts_with("vault:")
    {
        return Err("Workspace ID uses a reserved secret namespace prefix".to_string());
    }
    if !workspace_id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(
            "Workspace ID may only contain ASCII letters, digits, '.', '_', or '-'".to_string(),
        );
    }
    Ok(())
}

pub fn paired_token_key(workspace_id: &str) -> Result<String, String> {
    validate_paired_workspace_id(workspace_id)?;
    Ok(format!("paired:{workspace_id}:token"))
}

pub const ALLOWED_BYOK_PROVIDERS: &[&str] = &["anthropic", "openai", "google"];

pub fn validate_allowed_byok_provider_id(provider_id: &str) -> Result<&'static str, String> {
    ALLOWED_BYOK_PROVIDERS
        .iter()
        .copied()
        .find(|allowed| *allowed == provider_id)
        .ok_or_else(|| {
            format!(
                "Unsupported BYOK provider '{provider_id}' (expected one of: {})",
                ALLOWED_BYOK_PROVIDERS.join(", ")
            )
        })
}

pub fn validate_byok_provider_id(provider_id: &str) -> Result<&str, String> {
    if provider_id.is_empty() || provider_id.len() > 64 {
        return Err("BYOK provider ID must be 1..=64 characters".to_string());
    }
    if provider_id.contains(':')
        || provider_id.contains('/')
        || provider_id.contains('\\')
        || provider_id.contains("..")
    {
        return Err("BYOK provider ID contains forbidden path or namespace characters".to_string());
    }
    let bytes = provider_id.as_bytes();
    if !bytes[0].is_ascii_lowercase() {
        return Err("BYOK provider ID must start with a lowercase ASCII letter".to_string());
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
    {
        return Err(
            "BYOK provider ID may only contain lowercase ASCII letters, digits, '_', or '-'"
                .to_string(),
        );
    }
    Ok(provider_id)
}

pub fn byok_credential_key(provider_id: &str) -> Result<String, String> {
    let valid = validate_byok_provider_id(provider_id)?;
    Ok(format!("byok:{valid}"))
}

pub fn is_valid_installation_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() != 36 {
        return false;
    }
    for (idx, b) in trimmed.bytes().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

pub fn validate_importable_vault_key(key: &str) -> Result<(), String> {
    if key == VAULT_ENTRY_KEY || key.starts_with("vault:") {
        return Err("Reserved vault entry key cannot be imported".to_string());
    }
    if matches!(
        key,
        LOCAL_PG17_PASSWORD_KEY
            | LOCAL_AUTH_SECRET_KEY
            | LOCAL_AGENT_ENCRYPTION_KEY
            | LOCAL_INSTALLATION_ID_KEY
            | LOCAL_PERSONAL_TOKEN_KEY
            | LOCAL_OWNER_EMAIL_KEY
            | LOCAL_OWNER_PASSWORD_KEY
    ) {
        return Ok(());
    }
    if let Some(provider_id) = key.strip_prefix("byok:") {
        validate_allowed_byok_provider_id(provider_id)?;
        return Ok(());
    }
    if let Some(rest) = key.strip_prefix("paired:")
        && let Some(workspace_id) = rest.strip_suffix(":token")
    {
        validate_paired_workspace_id(workspace_id)?;
        return Ok(());
    }
    Err(format!("Unsupported or unrecognized secret key namespace: '{key}'"))
}

pub fn wipe_bytes(bytes: &mut [u8]) {
    for b in bytes.iter_mut() {
        // SAFETY: `b` is a valid mutable reference to an initialized byte in `bytes`.
        unsafe {
            ptr::write_volatile(b, 0);
        }
    }
    compiler_fence(Ordering::SeqCst);
}

pub fn wipe_string(s: &mut String) {
    // SAFETY: Writing ASCII `0x00` bytes preserves valid UTF-8 across the entire allocation.
    unsafe {
        wipe_bytes(s.as_bytes_mut());
    }
    s.clear();
}

fn wipe_entries_map(map: &mut BTreeMap<String, String>) {
    for value in map.values_mut() {
        wipe_string(value);
    }
    map.clear();
}

/// Heap-allocated secret string that wipes its buffer on Drop and redacts Debug/Display output.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretString(String);

impl SecretString {
    pub fn new(value: String) -> Self {
        Self(value)
    }

    pub fn expose(&self) -> &str {
        &self.0
    }

    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        self.0.len()
    }
}

impl From<String> for SecretString {
    fn from(value: String) -> Self {
        Self::new(value)
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl fmt::Display for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        wipe_string(&mut self.0);
    }
}

#[derive(Clone)]
pub struct LocalSecrets {
    pub pg_password: SecretString,
    pub auth_secret: SecretString,
    pub agent_encryption_key: SecretString,
}

impl fmt::Debug for LocalSecrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LocalSecrets")
            .field("pg_password", &self.pg_password)
            .field("auth_secret", &self.auth_secret)
            .field("agent_encryption_key", &self.agent_encryption_key)
            .finish()
    }
}

pub trait TokenStore: Send + Sync {
    fn set_token(&self, workspace_id: &str, token: &str) -> Result<(), String>;
    fn get_token(&self, workspace_id: &str) -> Result<Option<String>, String>;
    fn delete_token(&self, workspace_id: &str) -> Result<(), String>;

    #[allow(dead_code)]
    fn has_token(&self, workspace_id: &str) -> bool {
        matches!(self.get_token(workspace_id), Ok(Some(t)) if !t.is_empty())
    }

    fn backend_kind(&self) -> SecretStorageBackendKind {
        SecretStorageBackendKind::OsKeychain
    }

    fn storage_state(&self) -> SecretStorageState {
        SecretStorageState::Ready
    }

    fn availability_error(&self) -> Option<String> {
        None
    }

    fn is_available(&self) -> bool {
        !matches!(
            self.storage_state(),
            SecretStorageState::Unavailable | SecretStorageState::RecoveryRequired
        )
    }

    fn merge_snapshot_atomically(
        &self,
        _incoming: BTreeMap<String, String>,
    ) -> Result<MergeStats, String> {
        Err("Atomic vault merge is not supported by this secret store backend".to_string())
    }

    fn read_vault_snapshot_uncached(&self) -> Result<Option<BTreeMap<String, String>>, String> {
        Err("Uncached vault snapshot read is not supported by this secret store backend".to_string())
    }
}

trait RawKeyringBackend: Send + Sync {
    fn set_raw(&self, account: &str, secret: &str) -> Result<(), String>;
    fn get_raw(&self, account: &str) -> Result<Option<String>, String>;
    fn delete_raw(&self, account: &str) -> Result<(), String>;

    fn supports_legacy_per_key_migration(&self) -> bool {
        false
    }

    fn backend_kind(&self) -> SecretStorageBackendKind;
}

struct OsKeyringBackend {
    service_name: String,
    allow_legacy_per_key_migration: bool,
}

impl OsKeyringBackend {
    fn new(service_name: impl Into<String>, allow_legacy_per_key_migration: bool) -> Self {
        Self {
            service_name: service_name.into(),
            allow_legacy_per_key_migration,
        }
    }
}

impl RawKeyringBackend for OsKeyringBackend {
    fn set_raw(&self, account: &str, secret: &str) -> Result<(), String> {
        let entry = Entry::new(&self.service_name, account)
            .map_err(|e| format!("Failed to open OS Keychain entry: {e}"))?;
        entry
            .set_password(secret)
            .map_err(|e| format!("Failed to store secret in OS Keychain: {e}"))
    }

    fn get_raw(&self, account: &str) -> Result<Option<String>, String> {
        let entry = Entry::new(&self.service_name, account)
            .map_err(|e| format!("Failed to open OS Keychain entry: {e}"))?;
        match entry.get_password() {
            Ok(password) => Ok(Some(password)),
            Err(KeyringError::NoEntry) => Ok(None),
            Err(e) => Err(format!("Failed to read secret from OS Keychain: {e}")),
        }
    }

    fn delete_raw(&self, account: &str) -> Result<(), String> {
        let entry = Entry::new(&self.service_name, account)
            .map_err(|e| format!("Failed to open OS Keychain entry: {e}"))?;
        match entry.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(e) => Err(format!("Failed to delete secret from OS Keychain: {e}")),
        }
    }

    fn supports_legacy_per_key_migration(&self) -> bool {
        self.allow_legacy_per_key_migration
    }

    fn backend_kind(&self) -> SecretStorageBackendKind {
        SecretStorageBackendKind::OsKeychain
    }
}

fn is_path_inside_temp_dir(path: &Path) -> bool {
    let temp = std::env::temp_dir();
    if path.starts_with(&temp) {
        return true;
    }
    if let Ok(canon_temp) = fs::canonicalize(&temp) {
        if path.starts_with(&canon_temp) {
            return true;
        }
        if let Some(parent) = path.parent()
            && let Ok(canon_parent) = fs::canonicalize(parent)
            && canon_parent.starts_with(&canon_temp)
        {
            return true;
        }
    }
    false
}

#[cfg(unix)]
fn fsync_dir(dir: &Path) {
    use std::os::unix::fs::OpenOptionsExt;
    if let Ok(file) = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir)
    {
        let _ = file.sync_all();
    }
}

#[cfg(not(unix))]
fn fsync_dir(_dir: &Path) {}

#[cfg(unix)]
fn ensure_owner_only_dir(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    use std::os::unix::io::AsRawFd;

    if !dir.exists() {
        fs::create_dir_all(dir)
            .map_err(|e| format!("Failed to create secret vault directory: {e}"))?;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }

    let dir_file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir)
        .map_err(|e| {
            format!(
                "Secret vault directory '{}' is inaccessible or a symlink: {e}",
                dir.display()
            )
        })?;
    let meta = dir_file
        .metadata()
        .map_err(|e| format!("Failed to inspect secret vault directory metadata: {e}"))?;
    let my_uid = unsafe { libc::geteuid() };
    if meta.uid() != my_uid {
        return Err(format!(
            "Secret vault directory '{}' is owned by another user (uid={}, expected={my_uid})",
            dir.display(),
            meta.uid()
        ));
    }
    if meta.mode() & 0o077 != 0 {
        eprintln!(
            "OwnEverything Desktop: tightening loose permissions on secret vault directory '{}'",
            dir.display()
        );
        let rc = unsafe { libc::fchmod(dir_file.as_raw_fd(), 0o700) };
        if rc != 0 {
            return Err(format!(
                "Failed to tighten permissions on secret vault directory '{}': {}",
                dir.display(),
                std::io::Error::last_os_error()
            ));
        }
    }
    Ok(())
}

#[cfg(not(unix))]
fn ensure_owner_only_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create secret vault directory: {e}"))
}

fn sweep_stale_vault_temp_files(parent: &Path, filename: &str) {
    let prefix = format!(".{filename}.");
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with(&prefix) && name_str.ends_with(".tmp") {
            let path = entry.path();
            if fs::symlink_metadata(&path)
                .map(|m| m.file_type().is_file())
                .unwrap_or(false)
            {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

/// Owner-only (`0600`) local file vault backend used on unsigned / ad-hoc / debug macOS
/// builds to avoid legacy Login Keychain password modals (ADR 0099).
pub struct FileVaultBackend {
    vault_path: PathBuf,
}

impl FileVaultBackend {
    pub fn new(app_data_dir: &Path) -> Result<Self, String> {
        if is_path_inside_temp_dir(app_data_dir) {
            return Err(format!(
                "Refusing to store local secret vault inside a temporary directory ('{}')",
                app_data_dir.display()
            ));
        }
        ensure_owner_only_dir(app_data_dir)?;
        sweep_stale_vault_temp_files(app_data_dir, LOCAL_FILE_VAULT_FILENAME);
        Ok(Self {
            vault_path: app_data_dir.join(LOCAL_FILE_VAULT_FILENAME),
        })
    }

    #[cfg(test)]
    pub fn new_for_test(vault_path: PathBuf) -> Result<Self, String> {
        if let Some(parent) = vault_path.parent() {
            ensure_owner_only_dir(parent)?;
            if let Some(name) = vault_path.file_name().and_then(|n| n.to_str()) {
                sweep_stale_vault_temp_files(parent, name);
            }
        }
        Ok(Self { vault_path })
    }

    pub fn vault_path(&self) -> &Path {
        &self.vault_path
    }

    #[cfg(unix)]
    fn read_vault_file(&self) -> Result<Option<String>, String> {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        use std::os::unix::io::AsRawFd;

        if let Some(parent) = self.vault_path.parent()
            && parent.exists()
        {
            ensure_owner_only_dir(parent)?;
        }

        let mut file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&self.vault_path)
        {
            Ok(f) => f,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) if err.raw_os_error() == Some(libc::ELOOP) => {
                return Err(format!(
                    "Refusing to read local secret vault '{}': symbolic link detected",
                    self.vault_path.display()
                ));
            }
            Err(err) => {
                return Err(format!(
                    "Failed to open local secret vault '{}': {err}",
                    self.vault_path.display()
                ));
            }
        };

        let meta = file
            .metadata()
            .map_err(|e| format!("Failed to inspect local secret vault metadata: {e}"))?;
        if !meta.file_type().is_file() {
            return Err(format!(
                "Refusing to read local secret vault '{}': not a regular file",
                self.vault_path.display()
            ));
        }
        let my_uid = unsafe { libc::geteuid() };
        if meta.uid() != my_uid {
            return Err(format!(
                "Refusing to read local secret vault '{}': owned by another user (uid={}, expected={my_uid})",
                self.vault_path.display(),
                meta.uid()
            ));
        }
        if meta.nlink() != 1 {
            return Err(format!(
                "Refusing to read local secret vault '{}': unexpected hard link count ({})",
                self.vault_path.display(),
                meta.nlink()
            ));
        }
        if meta.len() > MAX_FILE_VAULT_BYTES {
            return Err(format!(
                "Refusing to read local secret vault '{}': size exceeds maximum limit ({} bytes)",
                self.vault_path.display(),
                MAX_FILE_VAULT_BYTES
            ));
        }
        if meta.mode() & 0o077 != 0 {
            eprintln!(
                "OwnEverything Desktop: tightening loose permissions on local secret vault '{}'",
                self.vault_path.display()
            );
            let rc = unsafe { libc::fchmod(file.as_raw_fd(), 0o600) };
            if rc != 0 {
                return Err(format!(
                    "Failed to tighten permissions on local secret vault '{}': {}",
                    self.vault_path.display(),
                    std::io::Error::last_os_error()
                ));
            }
        }

        let mut buf = String::new();
        file.read_to_string(&mut buf)
            .map_err(|e| format!("Failed to read local secret vault: {e}"))?;
        Ok(Some(buf))
    }

    #[cfg(not(unix))]
    fn read_vault_file(&self) -> Result<Option<String>, String> {
        let meta = match fs::symlink_metadata(&self.vault_path) {
            Ok(m) => m,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => {
                return Err(format!(
                    "Failed to inspect local secret vault '{}': {err}",
                    self.vault_path.display()
                ));
            }
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err(format!(
                "Refusing to read local secret vault '{}': must be a regular non-symlink file",
                self.vault_path.display()
            ));
        }
        if meta.len() > MAX_FILE_VAULT_BYTES {
            return Err("Local secret vault exceeds maximum allowed size".to_string());
        }
        let mut file = fs::File::open(&self.vault_path)
            .map_err(|e| format!("Failed to open local secret vault: {e}"))?;
        let mut buf = String::new();
        file.read_to_string(&mut buf)
            .map_err(|e| format!("Failed to read local secret vault: {e}"))?;
        Ok(Some(buf))
    }

    fn write_vault_file_atomic(&self, secret: &str) -> Result<(), String> {
        if secret.len() as u64 > MAX_FILE_VAULT_BYTES {
            return Err(format!(
                "Secret vault payload exceeds maximum allowed size ({MAX_FILE_VAULT_BYTES} bytes)"
            ));
        }
        let parent = self
            .vault_path
            .parent()
            .ok_or_else(|| "Secret vault path has no parent directory".to_string())?;
        ensure_owner_only_dir(parent)?;

        if let Ok(meta) = fs::symlink_metadata(&self.vault_path)
            && (meta.file_type().is_symlink() || !meta.file_type().is_file())
        {
            return Err(format!(
                "Refusing to overwrite local secret vault '{}': target is not a regular file",
                self.vault_path.display()
            ));
        }

        let filename = self
            .vault_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(LOCAL_FILE_VAULT_FILENAME);
        let rand_suffix = generate_base64url_secret(8)?;
        let tmp_path = parent.join(format!(
            ".{filename}.{}.{}.tmp",
            std::process::id(),
            rand_suffix.expose()
        ));

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }

        let mut tmp_file = opts
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temporary local secret vault file: {e}"))?;
        if let Err(err) = tmp_file
            .write_all(secret.as_bytes())
            .and_then(|()| tmp_file.sync_all())
        {
            drop(tmp_file);
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed to write local secret vault: {err}"));
        }
        drop(tmp_file);

        if let Err(err) = fs::rename(&tmp_path, &self.vault_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed to commit local secret vault: {err}"));
        }
        fsync_dir(parent);
        Ok(())
    }
}

impl RawKeyringBackend for FileVaultBackend {
    fn set_raw(&self, account: &str, secret: &str) -> Result<(), String> {
        if account != VAULT_ENTRY_KEY {
            return Err("Local secret vault only supports the consolidated vault entry".to_string());
        }
        self.write_vault_file_atomic(secret)
    }

    fn get_raw(&self, account: &str) -> Result<Option<String>, String> {
        if account != VAULT_ENTRY_KEY {
            return Ok(None);
        }
        self.read_vault_file()
    }

    fn delete_raw(&self, account: &str) -> Result<(), String> {
        if account != VAULT_ENTRY_KEY {
            return Ok(());
        }
        match fs::remove_file(&self.vault_path) {
            Ok(()) => {
                if let Some(parent) = self.vault_path.parent() {
                    fsync_dir(parent);
                }
                Ok(())
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("Failed to delete local secret vault: {err}")),
        }
    }

    fn supports_legacy_per_key_migration(&self) -> bool {
        false
    }

    fn backend_kind(&self) -> SecretStorageBackendKind {
        SecretStorageBackendKind::LocalFile
    }
}

#[cfg(target_os = "macos")]
mod macos_security {
    use super::{
        BUNDLE_IDENTIFIER, MacOsSigningInfo, RawKeyringBackend, SIGNED_SERVICE_NAME,
        SecretStorageBackendKind, VAULT_ENTRY_KEY, wipe_bytes,
    };
    use core_foundation::array::CFArray;
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::data::CFData;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::number::CFNumber;
    use core_foundation::string::CFString;
    use core_foundation_sys::base::{CFRelease, CFTypeRef, OSStatus};
    use core_foundation_sys::data::CFDataRef;
    use core_foundation_sys::dictionary::{CFDictionaryGetValue, CFDictionaryRef};
    use core_foundation_sys::string::CFStringRef;
    use security_framework_sys::base::{
        errSecAuthFailed, errSecDuplicateItem, errSecItemNotFound, errSecSuccess,
    };
    use security_framework_sys::code_signing::{
        SecCSFlags, SecCodeCopySelf, SecCodeRef, SecStaticCodeRef,
    };
    use security_framework_sys::item::{
        kSecAttrAccessGroup, kSecAttrAccount, kSecAttrService, kSecAttrSynchronizable, kSecClass,
        kSecClassGenericPassword, kSecReturnData, kSecUseAuthenticationUI,
        kSecUseDataProtectionKeychain, kSecValueData,
    };
    use security_framework_sys::keychain_item::{
        SecItemAdd, SecItemCopyMatching, SecItemDelete, SecItemUpdate,
    };
    use std::ffi::c_void;
    use std::ptr;

    const ERR_SEC_NOT_AVAILABLE: OSStatus = -25291;
    const ERR_SEC_INTERACTION_NOT_ALLOWED: OSStatus = -25308;
    const ERR_SEC_MISSING_ENTITLEMENT: OSStatus = -34018;

    const K_SEC_CS_SIGNING_INFORMATION: SecCSFlags = 1 << 1;
    const K_SEC_CS_REQUIREMENT_INFORMATION: SecCSFlags = 1 << 2;
    const K_SEC_CODE_SIGNATURE_ADHOC: u32 = 0x0002;

    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        static kSecCodeInfoTeamIdentifier: CFStringRef;
        static kSecCodeInfoFlags: CFStringRef;
        static kSecCodeInfoEntitlementsDict: CFStringRef;
        static kSecAttrAccessible: CFStringRef;
        static kSecAttrAccessibleAfterFirstUnlock: CFStringRef;
        static kSecUseAuthenticationUIFail: CFStringRef;

        fn SecCodeCopyStaticCode(
            code: SecCodeRef,
            flags: SecCSFlags,
            static_code: *mut SecStaticCodeRef,
        ) -> OSStatus;

        fn SecCodeCopySigningInformation(
            code: SecStaticCodeRef,
            flags: SecCSFlags,
            information: *mut CFDictionaryRef,
        ) -> OSStatus;
    }

    struct CfPtrGuard(CFTypeRef);

    impl Drop for CfPtrGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is an owned CoreFoundation object returned by a Copy/Create API.
                unsafe { CFRelease(self.0) };
            }
        }
    }

    pub fn inspect_macos_signing_info() -> MacOsSigningInfo {
        let mut code: SecCodeRef = ptr::null_mut();
        let rc_self = unsafe { SecCodeCopySelf(0, &mut code) };
        if rc_self != errSecSuccess || code.is_null() {
            return MacOsSigningInfo {
                inspection_error: Some(format!("SecCodeCopySelf failed (OSStatus={rc_self})")),
                ..Default::default()
            };
        }
        let _code_guard = CfPtrGuard(code as CFTypeRef);

        let mut static_code: SecStaticCodeRef = ptr::null_mut();
        let rc_static = unsafe { SecCodeCopyStaticCode(code, 0, &mut static_code) };
        if rc_static != errSecSuccess || static_code.is_null() {
            return MacOsSigningInfo {
                inspection_error: Some(format!(
                    "SecCodeCopyStaticCode failed (OSStatus={rc_static})"
                )),
                ..Default::default()
            };
        }
        let _static_guard = CfPtrGuard(static_code as CFTypeRef);

        let mut info_dict: CFDictionaryRef = ptr::null();
        let rc_info = unsafe {
            SecCodeCopySigningInformation(
                static_code,
                K_SEC_CS_SIGNING_INFORMATION | K_SEC_CS_REQUIREMENT_INFORMATION,
                &mut info_dict,
            )
        };
        if rc_info != errSecSuccess || info_dict.is_null() {
            return MacOsSigningInfo {
                inspection_error: Some(format!(
                    "SecCodeCopySigningInformation failed (OSStatus={rc_info})"
                )),
                ..Default::default()
            };
        }
        let _info_guard = CfPtrGuard(info_dict as CFTypeRef);

        let flags_val = unsafe {
            let raw = CFDictionaryGetValue(info_dict, kSecCodeInfoFlags as *const c_void);
            if raw.is_null() {
                0u32
            } else {
                CFNumber::wrap_under_get_rule(raw as _).to_i64().unwrap_or(0) as u32
            }
        };
        let is_adhoc = (flags_val & K_SEC_CODE_SIGNATURE_ADHOC) != 0;

        let team_id = unsafe {
            let raw = CFDictionaryGetValue(info_dict, kSecCodeInfoTeamIdentifier as *const c_void);
            if raw.is_null() {
                None
            } else {
                let s = CFString::wrap_under_get_rule(raw as CFStringRef).to_string();
                let trimmed = s.trim().to_string();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed)
                }
            }
        };
        let has_valid_team_id = team_id.is_some();

        let dp_access_group = if let Some(ref tid) = team_id
            && !is_adhoc
        {
            let expected_group = format!("{tid}.{BUNDLE_IDENTIFIER}");
            unsafe {
                let ent_raw =
                    CFDictionaryGetValue(info_dict, kSecCodeInfoEntitlementsDict as *const c_void);
                if ent_raw.is_null() {
                    None
                } else {
                    let key = CFString::new("keychain-access-groups");
                    let groups_raw = CFDictionaryGetValue(
                        ent_raw as CFDictionaryRef,
                        key.as_concrete_TypeRef() as *const c_void,
                    );
                    if groups_raw.is_null() {
                        None
                    } else {
                        let arr: CFArray<CFString> =
                            CFArray::wrap_under_get_rule(groups_raw as _);
                        let mut matched = None;
                        for idx in 0..arr.len() {
                            if let Some(item) = arr.get(idx)
                                && item.to_string() == expected_group
                            {
                                matched = Some(expected_group.clone());
                                break;
                            }
                        }
                        matched
                    }
                }
            }
        } else {
            None
        };

        MacOsSigningInfo {
            has_valid_team_id,
            is_adhoc,
            team_id,
            dp_access_group,
            inspection_error: None,
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum DataProtectionProbeError {
        MissingEntitlement,
        Unavailable { status: OSStatus, reason: String },
    }

    pub struct DataProtectionKeychainBackend {
        service_name: String,
        access_group: String,
    }

    impl DataProtectionKeychainBackend {
        pub fn new(access_group: String) -> Self {
            Self {
                service_name: SIGNED_SERVICE_NAME.to_string(),
                access_group,
            }
        }

        fn base_query_pairs(&self, account: &str) -> Vec<(CFString, CFType)> {
            unsafe {
                vec![
                    (
                        CFString::wrap_under_get_rule(kSecClass),
                        CFString::wrap_under_get_rule(kSecClassGenericPassword).into_CFType(),
                    ),
                    (
                        CFString::wrap_under_get_rule(kSecAttrService),
                        CFString::new(&self.service_name).into_CFType(),
                    ),
                    (
                        CFString::wrap_under_get_rule(kSecAttrAccount),
                        CFString::new(account).into_CFType(),
                    ),
                    (
                        CFString::wrap_under_get_rule(kSecAttrAccessGroup),
                        CFString::new(&self.access_group).into_CFType(),
                    ),
                    (
                        CFString::wrap_under_get_rule(kSecUseDataProtectionKeychain),
                        CFBoolean::true_value().into_CFType(),
                    ),
                    (
                        CFString::wrap_under_get_rule(kSecAttrSynchronizable),
                        CFBoolean::false_value().into_CFType(),
                    ),
                    (
                        CFString::wrap_under_get_rule(kSecUseAuthenticationUI),
                        CFString::wrap_under_get_rule(kSecUseAuthenticationUIFail).into_CFType(),
                    ),
                ]
            }
        }

        pub fn probe_available(&self) -> Result<(), DataProtectionProbeError> {
            let mut pairs = self.base_query_pairs(VAULT_ENTRY_KEY);
            unsafe {
                pairs.push((
                    CFString::wrap_under_get_rule(kSecReturnData),
                    CFBoolean::false_value().into_CFType(),
                ));
            }
            let query = CFDictionary::from_CFType_pairs(&pairs);
            let mut out: CFTypeRef = ptr::null();
            let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut out) };
            let _out_guard = CfPtrGuard(out);
            match status {
                s if s == errSecSuccess || s == errSecItemNotFound => Ok(()),
                s if s == ERR_SEC_MISSING_ENTITLEMENT => {
                    Err(DataProtectionProbeError::MissingEntitlement)
                }
                s if s == ERR_SEC_NOT_AVAILABLE => Err(DataProtectionProbeError::Unavailable {
                    status: s,
                    reason: "macOS Data Protection Keychain is temporarily unavailable (errSecNotAvailable)".to_string(),
                }),
                s if s == ERR_SEC_INTERACTION_NOT_ALLOWED => Err(DataProtectionProbeError::Unavailable {
                    status: s,
                    reason: "macOS Data Protection Keychain is locked or non-interactive access was denied (errSecInteractionNotAllowed)".to_string(),
                }),
                s if s == errSecAuthFailed => Err(DataProtectionProbeError::Unavailable {
                    status: s,
                    reason: "macOS Data Protection Keychain authentication failed (errSecAuthFailed)".to_string(),
                }),
                other => Err(DataProtectionProbeError::Unavailable {
                    status: other,
                    reason: format!(
                        "macOS Data Protection Keychain probe failed (OSStatus={other})"
                    ),
                }),
            }
        }
    }

    impl RawKeyringBackend for DataProtectionKeychainBackend {
        fn set_raw(&self, account: &str, secret: &str) -> Result<(), String> {
            let mut add_pairs = self.base_query_pairs(account);
            unsafe {
                add_pairs.push((
                    CFString::wrap_under_get_rule(kSecValueData),
                    CFData::from_buffer(secret.as_bytes()).into_CFType(),
                ));
                add_pairs.push((
                    CFString::wrap_under_get_rule(kSecAttrAccessible),
                    CFString::wrap_under_get_rule(kSecAttrAccessibleAfterFirstUnlock).into_CFType(),
                ));
            }
            let add_dict = CFDictionary::from_CFType_pairs(&add_pairs);
            let add_status = unsafe { SecItemAdd(add_dict.as_concrete_TypeRef(), ptr::null_mut()) };
            if add_status == errSecSuccess {
                return Ok(());
            }
            if add_status != errSecDuplicateItem {
                return Err(format!(
                    "Failed to store secret in macOS Data Protection Keychain (OSStatus={add_status})"
                ));
            }

            let search_dict = CFDictionary::from_CFType_pairs(&self.base_query_pairs(account));
            let update_pairs = unsafe {
                vec![
                    (
                        CFString::wrap_under_get_rule(kSecValueData),
                        CFData::from_buffer(secret.as_bytes()).into_CFType(),
                    ),
                    (
                        CFString::wrap_under_get_rule(kSecAttrAccessible),
                        CFString::wrap_under_get_rule(kSecAttrAccessibleAfterFirstUnlock)
                            .into_CFType(),
                    ),
                ]
            };
            let update_dict = CFDictionary::from_CFType_pairs(&update_pairs);
            let update_status = unsafe {
                SecItemUpdate(
                    search_dict.as_concrete_TypeRef(),
                    update_dict.as_concrete_TypeRef(),
                )
            };
            if update_status == errSecSuccess {
                Ok(())
            } else {
                Err(format!(
                    "Failed to update secret in macOS Data Protection Keychain (OSStatus={update_status})"
                ))
            }
        }

        fn get_raw(&self, account: &str) -> Result<Option<String>, String> {
            let mut pairs = self.base_query_pairs(account);
            unsafe {
                pairs.push((
                    CFString::wrap_under_get_rule(kSecReturnData),
                    CFBoolean::true_value().into_CFType(),
                ));
            }
            let query = CFDictionary::from_CFType_pairs(&pairs);
            let mut out: CFTypeRef = ptr::null();
            let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut out) };
            let _out_guard = CfPtrGuard(out);
            if status == errSecItemNotFound {
                return Ok(None);
            }
            if status != errSecSuccess {
                return Err(format!(
                    "Failed to read secret from macOS Data Protection Keychain (OSStatus={status})"
                ));
            }
            if out.is_null() {
                return Ok(None);
            }
            let cf_data = unsafe { CFData::wrap_under_get_rule(out as CFDataRef) };
            let mut bytes = cf_data.bytes().to_vec();
            let text_res = String::from_utf8(bytes.clone());
            wipe_bytes(&mut bytes);
            let text = text_res.map_err(|_| {
                "macOS Data Protection Keychain entry contains invalid UTF-8".to_string()
            })?;
            Ok(Some(text))
        }

        fn delete_raw(&self, account: &str) -> Result<(), String> {
            let query = CFDictionary::from_CFType_pairs(&self.base_query_pairs(account));
            let status = unsafe { SecItemDelete(query.as_concrete_TypeRef()) };
            if status == errSecSuccess || status == errSecItemNotFound {
                Ok(())
            } else {
                Err(format!(
                    "Failed to delete secret from macOS Data Protection Keychain (OSStatus={status})"
                ))
            }
        }

        fn supports_legacy_per_key_migration(&self) -> bool {
            false
        }

        fn backend_kind(&self) -> SecretStorageBackendKind {
            SecretStorageBackendKind::DataProtectionKeychain
        }
    }
}

#[derive(Serialize, Deserialize)]
struct VaultPayload {
    version: u32,
    entries: BTreeMap<String, String>,
}

impl Drop for VaultPayload {
    fn drop(&mut self) {
        wipe_entries_map(&mut self.entries);
    }
}

fn parse_vault_payload(raw: &mut String, store_label: &str) -> Result<BTreeMap<String, String>, String> {
    let parsed: Result<VaultPayload, _> = serde_json::from_str(raw);
    wipe_string(raw);
    let mut payload = parsed.map_err(|_| {
        format!("Corrupted secret vault '{VAULT_ENTRY_KEY}' in {store_label} (invalid JSON)")
    })?;
    if payload.version != VAULT_SCHEMA_VERSION {
        return Err(format!(
            "Unsupported secret vault version {} in {store_label}",
            payload.version
        ));
    }
    Ok(std::mem::take(&mut payload.entries))
}

fn has_valid_local_trio(entries: &BTreeMap<String, String>) -> bool {
    let has_pg = entries
        .get(LOCAL_PG17_PASSWORD_KEY)
        .is_some_and(|v| !v.trim().is_empty());
    let has_auth = entries
        .get(LOCAL_AUTH_SECRET_KEY)
        .is_some_and(|v| v.len() >= 32);
    let has_enc = entries
        .get(LOCAL_AGENT_ENCRYPTION_KEY)
        .is_some_and(|v| is_valid_agent_encryption_key(v));
    has_pg && has_auth && has_enc
}

fn count_present_local_trio_keys(entries: &BTreeMap<String, String>) -> usize {
    [
        LOCAL_PG17_PASSWORD_KEY,
        LOCAL_AUTH_SECRET_KEY,
        LOCAL_AGENT_ENCRYPTION_KEY,
    ]
    .iter()
    .filter(|k| entries.get(**k).is_some_and(|v| !v.trim().is_empty()))
    .count()
}

#[derive(Default)]
struct VaultCache {
    loaded: bool,
    vault_existed: bool,
    migrating_legacy: bool,
    entries: BTreeMap<String, String>,
    checked_legacy_keys: HashSet<String>,
}

impl Drop for VaultCache {
    fn drop(&mut self) {
        wipe_entries_map(&mut self.entries);
    }
}

struct VaultTokenStore<B: RawKeyringBackend> {
    backend: B,
    cache: Mutex<VaultCache>,
}

impl<B: RawKeyringBackend> VaultTokenStore<B> {
    fn new(backend: B) -> Self {
        Self {
            backend,
            cache: Mutex::new(VaultCache::default()),
        }
    }

    fn ensure_loaded(&self, cache: &mut VaultCache) -> Result<(), String> {
        if cache.loaded {
            return Ok(());
        }
        match self.backend.get_raw(VAULT_ENTRY_KEY)? {
            Some(mut raw) => {
                let entries =
                    parse_vault_payload(&mut raw, self.backend.backend_kind().display_label())?;
                cache.entries = entries;
                cache.vault_existed = true;
                cache.loaded = true;
                Ok(())
            }
            None => {
                cache.vault_existed = false;
                cache.loaded = true;
                Ok(())
            }
        }
    }

    fn persist_entries(&self, entries: &BTreeMap<String, String>) -> Result<(), String> {
        let payload = VaultPayload {
            version: VAULT_SCHEMA_VERSION,
            entries: entries.clone(),
        };
        let mut serialized = serde_json::to_string(&payload)
            .map_err(|_| "Failed to serialize secret vault payload".to_string())?;
        let res = self.backend.set_raw(VAULT_ENTRY_KEY, &serialized);
        wipe_string(&mut serialized);
        res
    }

    fn verify_persisted_uncached(&self, expected: &BTreeMap<String, String>) -> Result<(), String> {
        let Some(mut raw) = self.backend.get_raw(VAULT_ENTRY_KEY)? else {
            return Err(format!(
                "Verification failed: {} returned empty vault immediately after write",
                self.backend.backend_kind().display_label()
            ));
        };
        let mut persisted =
            parse_vault_payload(&mut raw, self.backend.backend_kind().display_label())?;
        let matches = persisted == *expected;
        wipe_entries_map(&mut persisted);
        if !matches {
            return Err(format!(
                "Verification failed: {} contents did not match written secret vault",
                self.backend.backend_kind().display_label()
            ));
        }
        Ok(())
    }
}

impl<B: RawKeyringBackend> TokenStore for VaultTokenStore<B> {
    fn set_token(&self, key: &str, token: &str) -> Result<(), String> {
        if key == VAULT_ENTRY_KEY || key.starts_with("vault:") {
            return Err("Reserved secret vault key cannot be written directly".to_string());
        }
        let mut cache = self
            .cache
            .lock()
            .map_err(|_| "Secret vault lock poisoned".to_string())?;
        self.ensure_loaded(&mut cache)?;

        let mut next = cache.entries.clone();
        next.insert(key.to_string(), token.to_string());
        let persist_res = self.persist_entries(&next);
        if persist_res.is_err() {
            wipe_entries_map(&mut next);
            return persist_res;
        }

        wipe_entries_map(&mut cache.entries);
        cache.entries = next;
        if !cache.migrating_legacy {
            cache.vault_existed = true;
        }
        Ok(())
    }

    fn get_token(&self, key: &str) -> Result<Option<String>, String> {
        if key == VAULT_ENTRY_KEY || key.starts_with("vault:") {
            return Err("Reserved secret vault key cannot be read directly".to_string());
        }
        let mut cache = self
            .cache
            .lock()
            .map_err(|_| "Secret vault lock poisoned".to_string())?;
        self.ensure_loaded(&mut cache)?;

        if let Some(value) = cache.entries.get(key) {
            return Ok(Some(value.clone()));
        }

        if !self.backend.supports_legacy_per_key_migration() {
            return Ok(None);
        }

        // Once the single-item vault exists (and we are not in the middle of a first-boot
        // legacy migration), never probe per-key legacy entries again.
        if cache.vault_existed && !cache.migrating_legacy {
            return Ok(None);
        }

        if cache.checked_legacy_keys.contains(key) {
            return Ok(None);
        }

        let legacy_lookup = self.backend.get_raw(key)?;
        // Record the lookup only after a successful backend query so transient errors
        // never permanently poison the cache with a false None.
        cache.checked_legacy_keys.insert(key.to_string());

        match legacy_lookup {
            Some(legacy_val) => {
                let mut next = cache.entries.clone();
                next.insert(key.to_string(), legacy_val.clone());
                if let Err(err) = self.persist_entries(&next) {
                    wipe_entries_map(&mut next);
                    return Err(err);
                }
                wipe_entries_map(&mut cache.entries);
                cache.entries = next;
                cache.migrating_legacy = true;
                cache.vault_existed = true;
                let _ = self.backend.delete_raw(key);
                Ok(Some(legacy_val))
            }
            None => Ok(None),
        }
    }

    fn delete_token(&self, key: &str) -> Result<(), String> {
        if key == VAULT_ENTRY_KEY || key.starts_with("vault:") {
            return Err("Reserved secret vault key cannot be deleted directly".to_string());
        }
        let mut cache = self
            .cache
            .lock()
            .map_err(|_| "Secret vault lock poisoned".to_string())?;
        self.ensure_loaded(&mut cache)?;

        let had_in_vault = cache.entries.contains_key(key);
        if had_in_vault {
            let mut next = cache.entries.clone();
            if let Some(mut removed) = next.remove(key) {
                wipe_string(&mut removed);
            }
            let persist_res = self.persist_entries(&next);
            if persist_res.is_err() {
                wipe_entries_map(&mut next);
                return persist_res;
            }
            wipe_entries_map(&mut cache.entries);
            cache.entries = next;
        }
        if self.backend.supports_legacy_per_key_migration()
            && (!cache.vault_existed || cache.migrating_legacy)
        {
            let _ = self.backend.delete_raw(key);
            cache.checked_legacy_keys.insert(key.to_string());
        }
        Ok(())
    }

    fn backend_kind(&self) -> SecretStorageBackendKind {
        self.backend.backend_kind()
    }

    fn merge_snapshot_atomically(
        &self,
        mut incoming: BTreeMap<String, String>,
    ) -> Result<MergeStats, String> {
        // Validate every incoming key namespace & format before touching state.
        let mut validation_error: Option<String> = None;
        for (k, v) in &incoming {
            if let Err(err) = validate_importable_vault_key(k) {
                validation_error = Some(err);
                break;
            }
            if v.is_empty() {
                validation_error = Some(format!("Cannot import empty value for secret key '{k}'"));
                break;
            }
            if k.starts_with("byok:") && v.chars().any(char::is_control) {
                validation_error = Some(format!(
                    "Imported BYOK credential '{k}' contains forbidden control characters"
                ));
                break;
            }
            if k == LOCAL_INSTALLATION_ID_KEY && !is_valid_installation_id(v) {
                validation_error =
                    Some("Imported local installation ID is not a valid UUID".to_string());
                break;
            }
        }
        if let Some(err) = validation_error {
            wipe_entries_map(&mut incoming);
            return Err(err);
        }

        let incoming_trio_count = count_present_local_trio_keys(&incoming);
        if incoming_trio_count > 0 && !has_valid_local_trio(&incoming) {
            wipe_entries_map(&mut incoming);
            return Err(
                "Legacy secret store contains an incomplete or invalid Local Mode secret set (expected pg17 password, auth secret, and encryption key together); refusing partial import"
                    .to_string(),
            );
        }

        // Hold the exact same vault mutex used by set_token/get_token/delete_token so
        // concurrent pairing/BYOK mutations can never be lost during import.
        let mut cache = self
            .cache
            .lock()
            .map_err(|_| "Secret vault lock poisoned".to_string())?;
        self.ensure_loaded(&mut cache)?;

        let existing_trio_count = count_present_local_trio_keys(&cache.entries);
        if existing_trio_count > 0 && !has_valid_local_trio(&cache.entries) {
            wipe_entries_map(&mut incoming);
            return Err(
                "Active secret vault contains a partial or corrupted Local Mode secret set; refusing to merge into an inconsistent vault"
                    .to_string(),
            );
        }

        if incoming_trio_count > 0 && existing_trio_count > 0 {
            let trio_matches = [
                LOCAL_PG17_PASSWORD_KEY,
                LOCAL_AUTH_SECRET_KEY,
                LOCAL_AGENT_ENCRYPTION_KEY,
            ]
            .iter()
            .all(|k| cache.entries.get(*k) == incoming.get(*k));
            if !trio_matches {
                wipe_entries_map(&mut incoming);
                return Err(
                    "Active secret vault already holds different Local Mode secrets than the legacy Keychain; refusing to overwrite or mix Local Mode keys"
                        .to_string(),
                );
            }
        }

        for owner_key in [
            LOCAL_OWNER_EMAIL_KEY,
            LOCAL_OWNER_PASSWORD_KEY,
            LOCAL_PERSONAL_TOKEN_KEY,
            LOCAL_INSTALLATION_ID_KEY,
        ] {
            if let (Some(existing_val), Some(incoming_val)) =
                (cache.entries.get(owner_key), incoming.get(owner_key))
                && existing_val != incoming_val
            {
                wipe_entries_map(&mut incoming);
                return Err(format!(
                    "Conflicting value for '{owner_key}' between active secret vault and legacy Keychain; refusing to overwrite"
                ));
            }
        }

        let mut merged = cache.entries.clone();
        let mut imported_keys = 0usize;
        let mut skipped_existing = 0usize;
        for (k, v) in incoming.iter() {
            if merged.contains_key(k) {
                skipped_existing += 1;
            } else {
                merged.insert(k.clone(), v.clone());
                imported_keys += 1;
            }
        }
        wipe_entries_map(&mut incoming);

        if imported_keys > 0 {
            if let Err(err) = self.persist_entries(&merged) {
                wipe_entries_map(&mut merged);
                return Err(err);
            }
            if let Err(err) = self.verify_persisted_uncached(&merged) {
                wipe_entries_map(&mut merged);
                return Err(err);
            }
            wipe_entries_map(&mut cache.entries);
            cache.entries = merged;
            cache.vault_existed = true;
            cache.loaded = true;
        } else {
            wipe_entries_map(&mut merged);
        }

        let has_local = has_valid_local_trio(&cache.entries);
        Ok(MergeStats {
            imported_keys,
            skipped_existing,
            has_local_secrets: has_local,
        })
    }

    fn read_vault_snapshot_uncached(&self) -> Result<Option<BTreeMap<String, String>>, String> {
        match self.backend.get_raw(VAULT_ENTRY_KEY)? {
            Some(mut raw) => Ok(Some(parse_vault_payload(
                &mut raw,
                self.backend.backend_kind().display_label(),
            )?)),
            None => Ok(None),
        }
    }
}

/// Per-key Credential Manager store for Windows, where a single credential blob
/// is capped at `CRED_MAX_CREDENTIAL_BLOB_SIZE` (~2,560 bytes UTF-16) and entries
/// are transparently unlocked by the user's login session without per-entry prompts.
/// Performs a one-time migration if a legacy consolidated `vault:v1` blob exists.
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
struct PerKeyCredentialStore<B: RawKeyringBackend> {
    backend: B,
    migration_lock: Mutex<bool>,
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
impl<B: RawKeyringBackend> PerKeyCredentialStore<B> {
    fn new(backend: B) -> Self {
        Self {
            backend,
            migration_lock: Mutex::new(false),
        }
    }

    fn ensure_legacy_vault_migrated(&self) -> Result<(), String> {
        let mut migrated = self
            .migration_lock
            .lock()
            .map_err(|_| "Per-key credential store lock poisoned".to_string())?;
        if *migrated {
            return Ok(());
        }

        if let Some(mut raw) = self.backend.get_raw(VAULT_ENTRY_KEY)? {
            let mut entries =
                parse_vault_payload(&mut raw, self.backend.backend_kind().display_label())?;
            for (k, v) in &entries {
                if k == VAULT_ENTRY_KEY || k.starts_with("vault:") {
                    continue;
                }
                if self.backend.get_raw(k)?.is_none() {
                    self.backend.set_raw(k, v)?;
                    let verified = self.backend.get_raw(k)?;
                    if verified.as_deref() != Some(v.as_str()) {
                        let msg = format!(
                            "Verification failed while migrating secret '{k}' from legacy vault"
                        );
                        wipe_entries_map(&mut entries);
                        return Err(msg);
                    }
                }
            }
            wipe_entries_map(&mut entries);
            let _ = self.backend.delete_raw(VAULT_ENTRY_KEY);
        }

        *migrated = true;
        Ok(())
    }
}

impl<B: RawKeyringBackend> TokenStore for PerKeyCredentialStore<B> {
    fn set_token(&self, key: &str, token: &str) -> Result<(), String> {
        if key == VAULT_ENTRY_KEY || key.starts_with("vault:") {
            return Err("Reserved secret vault key cannot be written directly".to_string());
        }
        self.ensure_legacy_vault_migrated()?;
        self.backend.set_raw(key, token)
    }

    fn get_token(&self, key: &str) -> Result<Option<String>, String> {
        if key == VAULT_ENTRY_KEY || key.starts_with("vault:") {
            return Err("Reserved secret vault key cannot be read directly".to_string());
        }
        self.ensure_legacy_vault_migrated()?;
        self.backend.get_raw(key)
    }

    fn delete_token(&self, key: &str) -> Result<(), String> {
        if key == VAULT_ENTRY_KEY || key.starts_with("vault:") {
            return Err("Reserved secret vault key cannot be deleted directly".to_string());
        }
        self.ensure_legacy_vault_migrated()?;
        self.backend.delete_raw(key)
    }

    fn backend_kind(&self) -> SecretStorageBackendKind {
        self.backend.backend_kind()
    }

    fn merge_snapshot_atomically(
        &self,
        mut incoming: BTreeMap<String, String>,
    ) -> Result<MergeStats, String> {
        self.ensure_legacy_vault_migrated()?;
        let mut imported_keys = 0usize;
        let mut skipped_existing = 0usize;
        for (k, v) in &incoming {
            if let Err(err) = validate_importable_vault_key(k) {
                wipe_entries_map(&mut incoming);
                return Err(err);
            }
            if v.is_empty() {
                let msg = format!("Cannot import empty value for secret key '{k}'");
                wipe_entries_map(&mut incoming);
                return Err(msg);
            }
        }
        for (k, v) in &incoming {
            if self.backend.get_raw(k)?.is_some() {
                skipped_existing += 1;
            } else {
                self.backend.set_raw(k, v)?;
                imported_keys += 1;
            }
        }
        let has_local = [
            LOCAL_PG17_PASSWORD_KEY,
            LOCAL_AUTH_SECRET_KEY,
            LOCAL_AGENT_ENCRYPTION_KEY,
        ]
        .iter()
        .all(|k| self.backend.get_raw(k).ok().flatten().is_some());
        wipe_entries_map(&mut incoming);
        Ok(MergeStats {
            imported_keys,
            skipped_existing,
            has_local_secrets: has_local,
        })
    }

    fn read_vault_snapshot_uncached(&self) -> Result<Option<BTreeMap<String, String>>, String> {
        Ok(None)
    }
}

/// Fail-closed store returned when an established protected Keychain backend is
/// unavailable, unentitled, or has a divergent recovery conflict.
pub struct UnavailableTokenStore {
    backend_kind: SecretStorageBackendKind,
    state: SecretStorageState,
    reason: String,
}

impl UnavailableTokenStore {
    pub fn new(
        backend_kind: SecretStorageBackendKind,
        state: SecretStorageState,
        reason: String,
    ) -> Self {
        Self {
            backend_kind,
            state,
            reason,
        }
    }
}

impl TokenStore for UnavailableTokenStore {
    fn set_token(&self, _workspace_id: &str, _token: &str) -> Result<(), String> {
        Err(self.reason.clone())
    }

    fn get_token(&self, _workspace_id: &str) -> Result<Option<String>, String> {
        Err(self.reason.clone())
    }

    fn delete_token(&self, _workspace_id: &str) -> Result<(), String> {
        Err(self.reason.clone())
    }

    fn backend_kind(&self) -> SecretStorageBackendKind {
        self.backend_kind
    }

    fn storage_state(&self) -> SecretStorageState {
        self.state
    }

    fn availability_error(&self) -> Option<String> {
        Some(self.reason.clone())
    }
}

/// OS Keychain token store backed by a single consolidated vault item (`vault:v1`)
/// with in-memory caching.
#[allow(dead_code)]
pub struct KeyringTokenStore {
    inner: VaultTokenStore<OsKeyringBackend>,
}

#[allow(dead_code)]
impl KeyringTokenStore {
    pub fn new() -> Self {
        Self {
            inner: VaultTokenStore::new(OsKeyringBackend::new(LEGACY_SERVICE_NAME, true)),
        }
    }
}

impl Default for KeyringTokenStore {
    fn default() -> Self {
        Self::new()
    }
}

impl TokenStore for KeyringTokenStore {
    fn set_token(&self, workspace_id: &str, token: &str) -> Result<(), String> {
        self.inner.set_token(workspace_id, token)
    }

    fn get_token(&self, workspace_id: &str) -> Result<Option<String>, String> {
        self.inner.get_token(workspace_id)
    }

    fn delete_token(&self, workspace_id: &str) -> Result<(), String> {
        self.inner.delete_token(workspace_id)
    }

    fn backend_kind(&self) -> SecretStorageBackendKind {
        self.inner.backend_kind()
    }

    fn merge_snapshot_atomically(
        &self,
        incoming: BTreeMap<String, String>,
    ) -> Result<MergeStats, String> {
        self.inner.merge_snapshot_atomically(incoming)
    }

    fn read_vault_snapshot_uncached(&self) -> Result<Option<BTreeMap<String, String>>, String> {
        self.inner.read_vault_snapshot_uncached()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileToKeychainMigrationOutcome {
    NoSourceFile,
    Migrated { source_path: PathBuf },
    SubsetCleanup { source_path: PathBuf },
    DivergentConflict { reason: String },
}

/// Silently upgrades an existing `secrets.v1.json` file vault into a signed Keychain
/// backend (`DataProtectionKeychain` or signed `OsKeychain`).
///
/// The caller MUST persist `secret_storage_backend` in `paired-desktop.json` BEFORE
/// calling `finalize_file_vault_migration_cleanup` to remove `source_path`.
pub fn migrate_file_vault_to_keychain(
    file_backend: &FileVaultBackend,
    dest_store: &dyn TokenStore,
) -> Result<FileToKeychainMigrationOutcome, String> {
    let source_path = file_backend.vault_path().to_path_buf();
    let Some(mut raw_file) = file_backend.get_raw(VAULT_ENTRY_KEY)? else {
        return Ok(FileToKeychainMigrationOutcome::NoSourceFile);
    };
    let mut file_entries = parse_vault_payload(
        &mut raw_file,
        SecretStorageBackendKind::LocalFile.display_label(),
    )?;
    if file_entries.is_empty() {
        return Ok(FileToKeychainMigrationOutcome::SubsetCleanup { source_path });
    }

    let existing_dest = dest_store.read_vault_snapshot_uncached()?;
    match existing_dest {
        None => {
            let merge_res = dest_store.merge_snapshot_atomically(file_entries);
            match merge_res {
                Ok(_) => Ok(FileToKeychainMigrationOutcome::Migrated { source_path }),
                Err(err) => Err(format!(
                    "Failed to migrate local secret vault into {}: {err}",
                    dest_store.backend_kind().display_label()
                )),
            }
        }
        Some(mut dest_entries) => {
            let is_subset = file_entries
                .iter()
                .all(|(k, v)| dest_entries.get(k) == Some(v));
            wipe_entries_map(&mut file_entries);
            wipe_entries_map(&mut dest_entries);
            if is_subset {
                Ok(FileToKeychainMigrationOutcome::SubsetCleanup { source_path })
            } else {
                Ok(FileToKeychainMigrationOutcome::DivergentConflict {
                    reason: format!(
                        "Both a local secret vault file ('{}') and an existing {} vault exist with different secrets. Refusing to overwrite either vault; resolve recovery before continuing.",
                        source_path.display(),
                        dest_store.backend_kind().display_label()
                    ),
                })
            }
        }
    }
}

pub fn finalize_file_vault_migration_cleanup(source_path: &Path) {
    match fs::remove_file(source_path) {
        Ok(()) => {
            if let Some(parent) = source_path.parent() {
                fsync_dir(parent);
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            eprintln!(
                "OwnEverything Desktop: unable to remove migrated local secret file '{}': {err}",
                source_path.display()
            );
        }
    }
}

pub struct PlatformStoreBootstrap {
    pub store: Arc<dyn TokenStore>,
    pub resolved_backend: SecretStorageBackendKind,
    pub should_persist_pin: bool,
    pub pending_source_file_to_unlink_after_pin: Option<PathBuf>,
}

pub fn initialize_platform_token_store(
    app_data_dir: &Path,
    pinned_backend: Option<SecretStorageBackendKind>,
    is_debug: bool,
) -> PlatformStoreBootstrap {
    #[cfg(target_os = "macos")]
    {
        let signing = if is_debug {
            MacOsSigningInfo::default()
        } else {
            macos_security::inspect_macos_signing_info()
        };
        let decision = decide_macos_backend(is_debug, pinned_backend, &signing);

        match decision {
            MacOsBackendDecision::FailClosed {
                backend,
                state,
                reason,
            } => PlatformStoreBootstrap {
                store: Arc::new(UnavailableTokenStore::new(backend, state, reason)),
                resolved_backend: backend,
                should_persist_pin: false,
                pending_source_file_to_unlink_after_pin: None,
            },
            MacOsBackendDecision::SelectFileVault => match FileVaultBackend::new(app_data_dir) {
                Ok(backend) => PlatformStoreBootstrap {
                    store: Arc::new(VaultTokenStore::new(backend)),
                    resolved_backend: SecretStorageBackendKind::LocalFile,
                    // Never overwrite a release Keychain pin from a debug build.
                    should_persist_pin: !is_debug && pinned_backend.is_none(),
                    pending_source_file_to_unlink_after_pin: None,
                },
                Err(err) => PlatformStoreBootstrap {
                    store: Arc::new(UnavailableTokenStore::new(
                        SecretStorageBackendKind::LocalFile,
                        SecretStorageState::Unavailable,
                        err,
                    )),
                    resolved_backend: SecretStorageBackendKind::LocalFile,
                    should_persist_pin: false,
                    pending_source_file_to_unlink_after_pin: None,
                },
            },
            MacOsBackendDecision::SelectDataProtectionKeychain { access_group } => {
                let dp = macos_security::DataProtectionKeychainBackend::new(access_group);
                match dp.probe_available() {
                    Ok(()) => {
                        let store: Arc<dyn TokenStore> = Arc::new(VaultTokenStore::new(dp));
                        finish_signed_keychain_bootstrap(
                            app_data_dir,
                            store,
                            SecretStorageBackendKind::DataProtectionKeychain,
                        )
                    }
                    Err(macos_security::DataProtectionProbeError::MissingEntitlement) => {
                        // Fail closed whenever an entitled build unexpectedly gets -34018
                        // or when already pinned to Data Protection Keychain.
                        PlatformStoreBootstrap {
                            store: Arc::new(UnavailableTokenStore::new(
                                SecretStorageBackendKind::DataProtectionKeychain,
                                SecretStorageState::RecoveryRequired,
                                "macOS Data Protection Keychain returned errSecMissingEntitlement (-34018) despite keychain-access-groups entitlement. Reinstall the provisioned release or reset secret storage recovery.".to_string(),
                            )),
                            resolved_backend: SecretStorageBackendKind::DataProtectionKeychain,
                            should_persist_pin: false,
                            pending_source_file_to_unlink_after_pin: None,
                        }
                    }
                    Err(macos_security::DataProtectionProbeError::Unavailable { reason, .. }) => {
                        PlatformStoreBootstrap {
                            store: Arc::new(UnavailableTokenStore::new(
                                SecretStorageBackendKind::DataProtectionKeychain,
                                SecretStorageState::Unavailable,
                                reason,
                            )),
                            resolved_backend: SecretStorageBackendKind::DataProtectionKeychain,
                            should_persist_pin: false,
                            pending_source_file_to_unlink_after_pin: None,
                        }
                    }
                }
            }
            MacOsBackendDecision::SelectSignedOsKeychain => {
                // Versioned signed-era service name avoids triggering legacy prompts on
                // items previously created by unsigned/ad-hoc builds (ADR 0099).
                let backend = OsKeyringBackend::new(SIGNED_SERVICE_NAME, false);
                let store: Arc<dyn TokenStore> = Arc::new(VaultTokenStore::new(backend));
                finish_signed_keychain_bootstrap(
                    app_data_dir,
                    store,
                    SecretStorageBackendKind::OsKeychain,
                )
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        let _ = (app_data_dir, pinned_backend, is_debug);
        PlatformStoreBootstrap {
            store: Arc::new(PerKeyCredentialStore::new(OsKeyringBackend::new(
                LEGACY_SERVICE_NAME,
                false,
            ))),
            resolved_backend: SecretStorageBackendKind::OsKeychain,
            should_persist_pin: false,
            pending_source_file_to_unlink_after_pin: None,
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app_data_dir, pinned_backend, is_debug);
        PlatformStoreBootstrap {
            store: Arc::new(VaultTokenStore::new(OsKeyringBackend::new(
                LEGACY_SERVICE_NAME,
                true,
            ))),
            resolved_backend: SecretStorageBackendKind::OsKeychain,
            should_persist_pin: false,
            pending_source_file_to_unlink_after_pin: None,
        }
    }
}

#[cfg(target_os = "macos")]
fn finish_signed_keychain_bootstrap(
    app_data_dir: &Path,
    store: Arc<dyn TokenStore>,
    backend_kind: SecretStorageBackendKind,
) -> PlatformStoreBootstrap {
    let candidate_file = app_data_dir.join(LOCAL_FILE_VAULT_FILENAME);
    if !candidate_file.exists() {
        return PlatformStoreBootstrap {
            store,
            resolved_backend: backend_kind,
            should_persist_pin: true,
            pending_source_file_to_unlink_after_pin: None,
        };
    }

    let file_backend = match FileVaultBackend::new(app_data_dir) {
        Ok(fb) => fb,
        Err(err) => {
            return PlatformStoreBootstrap {
                store: Arc::new(UnavailableTokenStore::new(
                    backend_kind,
                    SecretStorageState::RecoveryRequired,
                    format!(
                        "Found existing local secret vault file but could not safely inspect it for migration: {err}"
                    ),
                )),
                resolved_backend: backend_kind,
                should_persist_pin: false,
                pending_source_file_to_unlink_after_pin: None,
            };
        }
    };

    match migrate_file_vault_to_keychain(&file_backend, store.as_ref()) {
        Ok(FileToKeychainMigrationOutcome::NoSourceFile) => PlatformStoreBootstrap {
            store,
            resolved_backend: backend_kind,
            should_persist_pin: true,
            pending_source_file_to_unlink_after_pin: None,
        },
        Ok(
            FileToKeychainMigrationOutcome::Migrated { source_path }
            | FileToKeychainMigrationOutcome::SubsetCleanup { source_path },
        ) => PlatformStoreBootstrap {
            store,
            resolved_backend: backend_kind,
            should_persist_pin: true,
            pending_source_file_to_unlink_after_pin: Some(source_path),
        },
        Ok(FileToKeychainMigrationOutcome::DivergentConflict { reason }) => {
            PlatformStoreBootstrap {
                store: Arc::new(UnavailableTokenStore::new(
                    backend_kind,
                    SecretStorageState::RecoveryRequired,
                    reason,
                )),
                resolved_backend: backend_kind,
                should_persist_pin: false,
                pending_source_file_to_unlink_after_pin: None,
            }
        }
        Err(err) => PlatformStoreBootstrap {
            store: Arc::new(UnavailableTokenStore::new(
                backend_kind,
                SecretStorageState::RecoveryRequired,
                err,
            )),
            resolved_backend: backend_kind,
            should_persist_pin: false,
            pending_source_file_to_unlink_after_pin: None,
        },
    }
}

/// Strictly read-only interface to the legacy `com.owneverything.desktop` OS Keychain
/// service used exclusively during explicit user-initiated recovery.
pub trait LegacyKeyringReader: Send + Sync {
    fn read_legacy_raw(&self, account: &str) -> Result<Option<String>, LegacyReadError>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LegacyReadError {
    UserCancelled(String),
    BackendError(String),
}

impl fmt::Display for LegacyReadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UserCancelled(msg) | Self::BackendError(msg) => f.write_str(msg),
        }
    }
}

pub struct OsLegacyKeyringReader {
    service_name: String,
}

impl OsLegacyKeyringReader {
    pub fn new() -> Self {
        Self {
            service_name: LEGACY_SERVICE_NAME.to_string(),
        }
    }
}

impl Default for OsLegacyKeyringReader {
    fn default() -> Self {
        Self::new()
    }
}

impl LegacyKeyringReader for OsLegacyKeyringReader {
    fn read_legacy_raw(&self, account: &str) -> Result<Option<String>, LegacyReadError> {
        let entry = Entry::new(&self.service_name, account).map_err(|e| {
            LegacyReadError::BackendError(format!("Failed to open legacy Keychain entry: {e}"))
        })?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(KeyringError::NoEntry) => Ok(None),
            Err(err) => {
                let msg = err.to_string();
                let lower = msg.to_ascii_lowercase();
                if lower.contains("canceled")
                    || lower.contains("cancelled")
                    || lower.contains("denied")
                    || lower.contains("-128")
                    || lower.contains("-25293")
                {
                    Err(LegacyReadError::UserCancelled(
                        "Legacy macOS Keychain access was cancelled or denied; no secrets were modified."
                            .to_string(),
                    ))
                } else {
                    Err(LegacyReadError::BackendError(format!(
                        "Failed to read legacy Keychain item: {msg}"
                    )))
                }
            }
        }
    }
}

fn enumerate_legacy_fallback_keys(known_workspace_ids: &[String]) -> Vec<String> {
    let mut keys = vec![
        LOCAL_PG17_PASSWORD_KEY.to_string(),
        LOCAL_AUTH_SECRET_KEY.to_string(),
        LOCAL_AGENT_ENCRYPTION_KEY.to_string(),
        LOCAL_INSTALLATION_ID_KEY.to_string(),
        LOCAL_PERSONAL_TOKEN_KEY.to_string(),
        LOCAL_OWNER_EMAIL_KEY.to_string(),
        LOCAL_OWNER_PASSWORD_KEY.to_string(),
    ];
    for provider in ALLOWED_BYOK_PROVIDERS {
        if let Ok(key) = byok_credential_key(provider) {
            keys.push(key);
        }
    }
    for ws_id in known_workspace_ids {
        if let Ok(key) = paired_token_key(ws_id) {
            keys.push(key);
        }
    }
    keys
}

/// Atomically imports secrets from the legacy `com.owneverything.desktop` OS Keychain
/// into `active_store` without ever modifying or deleting legacy Keychain entries.
pub fn import_legacy_keychain_into_store(
    legacy_reader: &dyn LegacyKeyringReader,
    active_store: &dyn TokenStore,
    known_workspace_ids: &[String],
    existing_config_installation_id: Option<&str>,
) -> Result<LegacyImportResult, String> {
    if !active_store.is_available() {
        return Err(active_store.availability_error().unwrap_or_else(|| {
            "Active secret store is unavailable; resolve storage state before importing".to_string()
        }));
    }

    let mut collected: BTreeMap<String, String> = BTreeMap::new();

    // 1. Read consolidated `vault:v1` first to minimize legacy Keychain prompts.
    let vault_raw = legacy_reader
        .read_legacy_raw(VAULT_ENTRY_KEY)
        .map_err(|e| e.to_string())?;
    let vault_existed = vault_raw.is_some();
    if let Some(mut raw) = vault_raw {
        let mut parsed = parse_vault_payload(&mut raw, "legacy OS Keychain")?;
        for (k, v) in parsed.iter() {
            validate_importable_vault_key(k).inspect_err(|_| {
                wipe_entries_map(&mut collected);
            })?;
            collected.insert(k.clone(), v.clone());
        }
        wipe_entries_map(&mut parsed);
    }

    // 2. If `vault:v1` was absent, or partially migrated (missing any enumerated legacy key),
    //    probe explicitly enumerated per-key legacy items read-only.
    let fallback_keys = enumerate_legacy_fallback_keys(known_workspace_ids);
    let should_probe_per_key = !vault_existed
        || !has_valid_local_trio(&collected)
        || fallback_keys.iter().any(|k| !collected.contains_key(k));
    if should_probe_per_key {
        for key in fallback_keys {
            if collected.contains_key(&key) {
                continue;
            }
            match legacy_reader.read_legacy_raw(&key) {
                Ok(Some(val)) if !val.is_empty() => {
                    collected.insert(key, val);
                }
                Ok(_) => {}
                Err(err) => {
                    wipe_entries_map(&mut collected);
                    return Err(err.to_string());
                }
            }
        }
    }

    if collected.is_empty() {
        return Ok(LegacyImportResult {
            imported_keys: 0,
            skipped_existing: 0,
            has_local_secrets: has_local_secrets(active_store),
            imported_installation_id: None,
        });
    }

    // 3. Validate installation ID does not silently conflict with an already-configured ID.
    let imported_installation_id = collected
        .get(LOCAL_INSTALLATION_ID_KEY)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(ref incoming_id) = imported_installation_id {
        if !is_valid_installation_id(incoming_id) {
            wipe_entries_map(&mut collected);
            return Err("Legacy Keychain contains an invalid local installation ID".to_string());
        }
        if let Some(existing_id) = existing_config_installation_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && existing_id != incoming_id
        {
            wipe_entries_map(&mut collected);
            return Err(
                "Legacy Keychain contains a different local installation ID than paired-desktop.json; refusing to overwrite existing local identity"
                    .to_string(),
            );
        }
    }

    // 4. Atomically merge, write, verify uncached, and update cache under the vault mutex.
    let stats = active_store.merge_snapshot_atomically(collected)?;
    Ok(LegacyImportResult {
        imported_keys: stats.imported_keys,
        skipped_existing: stats.skipped_existing,
        has_local_secrets: stats.has_local_secrets,
        imported_installation_id,
    })
}

fn random_bytes(len: usize) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; len];
    getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG failure: {e}"))?;
    Ok(buf)
}

pub fn generate_base64url_secret(num_bytes: usize) -> Result<SecretString, String> {
    let mut bytes = random_bytes(num_bytes)?;
    let encoded = URL_SAFE_NO_PAD.encode(&bytes);
    wipe_bytes(&mut bytes);
    Ok(SecretString::new(encoded))
}

pub fn generate_base64_key(num_bytes: usize) -> Result<SecretString, String> {
    let mut bytes = random_bytes(num_bytes)?;
    let encoded = STANDARD.encode(&bytes);
    wipe_bytes(&mut bytes);
    Ok(SecretString::new(encoded))
}

pub fn is_valid_agent_encryption_key(raw: &str) -> bool {
    if raw.len() != 44 || !raw.ends_with('=') {
        return false;
    }
    let bytes = raw.as_bytes();
    if !bytes[..43]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'+' || *b == b'/')
    {
        return false;
    }
    matches!(STANDARD.decode(raw), Ok(decoded) if decoded.len() == 32)
}

pub fn ensure_local_secrets(store: &dyn TokenStore) -> Result<LocalSecrets, String> {
    let pg_password = match store.get_token(LOCAL_PG17_PASSWORD_KEY)? {
        Some(existing) if !existing.trim().is_empty() => SecretString::new(existing),
        _ => {
            let generated = generate_base64url_secret(32)?;
            store.set_token(LOCAL_PG17_PASSWORD_KEY, generated.expose())?;
            generated
        }
    };

    let auth_secret = match store.get_token(LOCAL_AUTH_SECRET_KEY)? {
        Some(existing) if existing.len() >= 32 => SecretString::new(existing),
        _ => {
            let generated = generate_base64url_secret(48)?;
            store.set_token(LOCAL_AUTH_SECRET_KEY, generated.expose())?;
            generated
        }
    };

    let agent_encryption_key = match store.get_token(LOCAL_AGENT_ENCRYPTION_KEY)? {
        Some(existing) if is_valid_agent_encryption_key(&existing) => SecretString::new(existing),
        _ => {
            let generated = generate_base64_key(32)?;
            store.set_token(LOCAL_AGENT_ENCRYPTION_KEY, generated.expose())?;
            generated
        }
    };

    Ok(LocalSecrets {
        pg_password,
        auth_secret,
        agent_encryption_key,
    })
}

pub fn get_local_secrets(store: &dyn TokenStore) -> Result<Option<LocalSecrets>, String> {
    let Some(pg_password) = store
        .get_token(LOCAL_PG17_PASSWORD_KEY)?
        .filter(|v| !v.trim().is_empty())
    else {
        return Ok(None);
    };
    let Some(auth_secret) = store
        .get_token(LOCAL_AUTH_SECRET_KEY)?
        .filter(|v| v.len() >= 32)
    else {
        return Ok(None);
    };
    let Some(agent_encryption_key) = store
        .get_token(LOCAL_AGENT_ENCRYPTION_KEY)?
        .filter(|v| is_valid_agent_encryption_key(v))
    else {
        return Ok(None);
    };

    Ok(Some(LocalSecrets {
        pg_password: SecretString::new(pg_password),
        auth_secret: SecretString::new(auth_secret),
        agent_encryption_key: SecretString::new(agent_encryption_key),
    }))
}

pub fn has_local_secrets(store: &dyn TokenStore) -> bool {
    matches!(get_local_secrets(store), Ok(Some(_)))
}

pub fn set_paired_workspace_token(
    store: &dyn TokenStore,
    workspace_id: &str,
    token: &str,
) -> Result<(), String> {
    let key = paired_token_key(workspace_id)?;
    store.set_token(&key, token)
}

pub fn get_paired_workspace_token(
    store: &dyn TokenStore,
    workspace_id: &str,
) -> Result<Option<String>, String> {
    let key = paired_token_key(workspace_id)?;
    Ok(store
        .get_token(&key)?
        .filter(|tok| !tok.trim().is_empty()))
}

pub fn has_paired_workspace_token(store: &dyn TokenStore, workspace_id: &str) -> bool {
    matches!(get_paired_workspace_token(store, workspace_id), Ok(Some(t)) if !t.is_empty())
}

pub fn delete_paired_workspace_token(
    store: &dyn TokenStore,
    workspace_id: &str,
) -> Result<(), String> {
    let key = paired_token_key(workspace_id)?;
    store.delete_token(&key)
}

pub fn generate_installation_id() -> Result<String, String> {
    let mut bytes = random_bytes(16)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let uuid = format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15],
    );
    wipe_bytes(&mut bytes);
    Ok(uuid)
}

#[allow(dead_code)]
pub fn ensure_local_installation_id(store: &dyn TokenStore) -> Result<String, String> {
    if let Some(existing) = get_local_installation_id(store)? {
        return Ok(existing);
    }
    let id = generate_installation_id()?;
    store.set_token(LOCAL_INSTALLATION_ID_KEY, &id)?;
    Ok(id)
}

pub fn get_local_installation_id(store: &dyn TokenStore) -> Result<Option<String>, String> {
    Ok(store
        .get_token(LOCAL_INSTALLATION_ID_KEY)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty()))
}

pub fn set_local_personal_token(store: &dyn TokenStore, token: &str) -> Result<(), String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err("Local personal token must not be empty".to_string());
    }
    store.set_token(LOCAL_PERSONAL_TOKEN_KEY, trimmed)
}

pub fn get_local_personal_token(store: &dyn TokenStore) -> Result<Option<String>, String> {
    Ok(store
        .get_token(LOCAL_PERSONAL_TOKEN_KEY)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty()))
}

#[allow(dead_code)]
pub fn delete_local_personal_token(store: &dyn TokenStore) -> Result<(), String> {
    store.delete_token(LOCAL_PERSONAL_TOKEN_KEY)
}

pub fn set_local_owner_email(store: &dyn TokenStore, email: &str) -> Result<(), String> {
    let trimmed = email.trim();
    if trimmed.is_empty() {
        return Err("Local owner email must not be empty".to_string());
    }
    store.set_token(LOCAL_OWNER_EMAIL_KEY, trimmed)
}

pub fn get_local_owner_email(store: &dyn TokenStore) -> Result<Option<String>, String> {
    Ok(store
        .get_token(LOCAL_OWNER_EMAIL_KEY)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty()))
}

#[allow(dead_code)]
pub fn delete_local_owner_email(store: &dyn TokenStore) -> Result<(), String> {
    store.delete_token(LOCAL_OWNER_EMAIL_KEY)
}

pub fn set_local_owner_password(store: &dyn TokenStore, password: &str) -> Result<(), String> {
    if password.is_empty() {
        return Err("Local owner password must not be empty".to_string());
    }
    store.set_token(LOCAL_OWNER_PASSWORD_KEY, password)
}

pub fn get_local_owner_password(store: &dyn TokenStore) -> Result<Option<SecretString>, String> {
    Ok(store
        .get_token(LOCAL_OWNER_PASSWORD_KEY)?
        .filter(|s| !s.is_empty())
        .map(SecretString::new))
}

#[allow(dead_code)]
pub fn delete_local_owner_password(store: &dyn TokenStore) -> Result<(), String> {
    store.delete_token(LOCAL_OWNER_PASSWORD_KEY)
}

pub fn set_byok_credential(
    store: &dyn TokenStore,
    provider_id: &str,
    secret: &str,
) -> Result<(), String> {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return Err("BYOK credential must not be empty".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("BYOK credential must not contain control characters".to_string());
    }
    let key = byok_credential_key(provider_id)?;
    store.set_token(&key, trimmed)
}

pub fn get_byok_credential(
    store: &dyn TokenStore,
    provider_id: &str,
) -> Result<Option<SecretString>, String> {
    let key = byok_credential_key(provider_id)?;
    Ok(store
        .get_token(&key)?
        .filter(|s| !s.trim().is_empty())
        .map(SecretString::new))
}

pub fn delete_byok_credential(store: &dyn TokenStore, provider_id: &str) -> Result<(), String> {
    let key = byok_credential_key(provider_id)?;
    store.delete_token(&key)
}

#[cfg(test)]
pub mod test_support {
    use super::{
        MergeStats, SecretStorageBackendKind, TokenStore, count_present_local_trio_keys,
        has_valid_local_trio, validate_importable_vault_key,
    };
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    #[derive(Default)]
    pub struct InMemoryTokenStore {
        tokens: Mutex<BTreeMap<String, String>>,
        backend: Option<SecretStorageBackendKind>,
    }

    impl InMemoryTokenStore {
        pub fn with_backend(backend: SecretStorageBackendKind) -> Self {
            Self {
                tokens: Mutex::new(BTreeMap::new()),
                backend: Some(backend),
            }
        }
    }

    impl TokenStore for InMemoryTokenStore {
        fn set_token(&self, workspace_id: &str, token: &str) -> Result<(), String> {
            self.tokens
                .lock()
                .map_err(|_| "Lock poisoned".to_string())?
                .insert(workspace_id.to_string(), token.to_string());
            Ok(())
        }

        fn get_token(&self, workspace_id: &str) -> Result<Option<String>, String> {
            Ok(self
                .tokens
                .lock()
                .map_err(|_| "Lock poisoned".to_string())?
                .get(workspace_id)
                .cloned())
        }

        fn delete_token(&self, workspace_id: &str) -> Result<(), String> {
            self.tokens
                .lock()
                .map_err(|_| "Lock poisoned".to_string())?
                .remove(workspace_id);
            Ok(())
        }

        fn backend_kind(&self) -> SecretStorageBackendKind {
            self.backend.unwrap_or(SecretStorageBackendKind::LocalFile)
        }

        fn merge_snapshot_atomically(
            &self,
            incoming: BTreeMap<String, String>,
        ) -> Result<MergeStats, String> {
            for (k, v) in &incoming {
                validate_importable_vault_key(k)?;
                if v.is_empty() {
                    return Err(format!("Empty secret value for '{k}'"));
                }
            }
            if count_present_local_trio_keys(&incoming) > 0 && !has_valid_local_trio(&incoming) {
                return Err("Incomplete Local Mode trio".to_string());
            }
            let mut map = self.tokens.lock().map_err(|_| "Lock poisoned".to_string())?;
            let mut imported_keys = 0usize;
            let mut skipped_existing = 0usize;
            for (k, v) in incoming {
                if let std::collections::btree_map::Entry::Vacant(slot) = map.entry(k) {
                    slot.insert(v);
                    imported_keys += 1;
                } else {
                    skipped_existing += 1;
                }
            }
            Ok(MergeStats {
                imported_keys,
                skipped_existing,
                has_local_secrets: has_valid_local_trio(&map),
            })
        }

        fn read_vault_snapshot_uncached(&self) -> Result<Option<BTreeMap<String, String>>, String> {
            let map = self.tokens.lock().map_err(|_| "Lock poisoned".to_string())?;
            if map.is_empty() {
                Ok(None)
            } else {
                Ok(Some(map.clone()))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        FileToKeychainMigrationOutcome, FileVaultBackend, LOCAL_AGENT_ENCRYPTION_KEY,
        LOCAL_AUTH_SECRET_KEY, LOCAL_FILE_VAULT_FILENAME, LOCAL_INSTALLATION_ID_KEY,
        LOCAL_OWNER_EMAIL_KEY, LOCAL_OWNER_PASSWORD_KEY, LOCAL_PERSONAL_TOKEN_KEY,
        LOCAL_PG17_PASSWORD_KEY, LegacyKeyringReader, LegacyReadError, MacOsBackendDecision,
        MacOsSigningInfo, RawKeyringBackend, SecretStorageBackendKind, SecretStorageState,
        SecretString, TokenStore, UnavailableTokenStore, VAULT_ENTRY_KEY, VaultTokenStore,
        byok_credential_key, decide_macos_backend, delete_byok_credential,
        delete_local_owner_email, delete_local_owner_password, delete_local_personal_token,
        delete_paired_workspace_token, ensure_local_installation_id, ensure_local_secrets,
        generate_base64_key, generate_base64url_secret, generate_installation_id,
        get_byok_credential, get_local_installation_id, get_local_owner_email,
        get_local_owner_password, get_local_personal_token, get_local_secrets,
        get_paired_workspace_token, has_local_secrets, has_paired_workspace_token,
        import_legacy_keychain_into_store, is_valid_agent_encryption_key, is_valid_installation_id,
        migrate_file_vault_to_keychain, paired_token_key, set_byok_credential,
        set_local_owner_email, set_local_owner_password, set_local_personal_token,
        set_paired_workspace_token, test_support::InMemoryTokenStore, validate_byok_provider_id,
        wipe_bytes,
    };
    use std::collections::{BTreeMap, HashMap};
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    fn make_test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "oe-keychain-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        }
        dir
    }

    #[test]
    fn token_store_roundtrip_and_delete() {
        let store = InMemoryTokenStore::default();
        assert!(!store.has_token("ws-1"));
        assert_eq!(store.get_token("ws-1").unwrap(), None);

        store.set_token("ws-1", "oe_user_secret_abc").unwrap();
        assert!(store.has_token("ws-1"));
        assert_eq!(
            store.get_token("ws-1").unwrap(),
            Some("oe_user_secret_abc".to_string())
        );

        store.delete_token("ws-1").unwrap();
        assert!(!store.has_token("ws-1"));
        assert_eq!(store.get_token("ws-1").unwrap(), None);
        store.delete_token("ws-1").unwrap();
    }

    #[test]
    fn secret_string_redacts_debug_display_and_wipes_bytes() {
        let secret = SecretString::new("super-secret-pg-password".to_string());
        assert_eq!(format!("{secret:?}"), "[REDACTED]");
        assert_eq!(format!("{secret}"), "[REDACTED]");
        assert_eq!(secret.expose(), "super-secret-pg-password");

        let mut raw = b"sensitive-buffer".to_vec();
        wipe_bytes(&mut raw);
        assert!(raw.iter().all(|b| *b == 0));
    }

    #[test]
    fn ensure_local_secrets_generates_valid_formats_and_persists_idempotently() {
        let store = InMemoryTokenStore::default();
        assert!(!has_local_secrets(&store));
        assert!(get_local_secrets(&store).unwrap().is_none());

        let first = ensure_local_secrets(&store).unwrap();
        assert_eq!(first.pg_password.len(), 43);
        assert_eq!(first.auth_secret.len(), 64);
        assert!(is_valid_agent_encryption_key(
            first.agent_encryption_key.expose()
        ));
        assert!(format!("{first:?}").contains("[REDACTED]"));
        assert!(!format!("{first:?}").contains(first.pg_password.expose()));
        assert!(!format!("{first:?}").contains(first.auth_secret.expose()));
        assert!(!format!("{first:?}").contains(first.agent_encryption_key.expose()));

        assert!(has_local_secrets(&store));
        assert!(store.has_token(LOCAL_PG17_PASSWORD_KEY));
        assert!(store.has_token(LOCAL_AUTH_SECRET_KEY));
        assert!(store.has_token(LOCAL_AGENT_ENCRYPTION_KEY));

        let second = ensure_local_secrets(&store).unwrap();
        assert_eq!(first.pg_password.expose(), second.pg_password.expose());
        assert_eq!(first.auth_secret.expose(), second.auth_secret.expose());
        assert_eq!(
            first.agent_encryption_key.expose(),
            second.agent_encryption_key.expose()
        );
    }

    #[test]
    fn paired_workspace_token_uses_strict_namespace_and_blocks_local_collision() {
        let store = InMemoryTokenStore::default();
        let secrets = ensure_local_secrets(&store).unwrap();
        assert_eq!(
            paired_token_key("ws_123.prod-1").unwrap(),
            "paired:ws_123.prod-1:token"
        );

        set_paired_workspace_token(&store, "ws_123", "oe_user_abc").unwrap();
        assert_eq!(
            store.get_token("paired:ws_123:token").unwrap(),
            Some("oe_user_abc".to_string())
        );
        assert!(has_paired_workspace_token(&store, "ws_123"));
        assert_eq!(
            get_paired_workspace_token(&store, "ws_123").unwrap(),
            Some("oe_user_abc".to_string())
        );

        for forbidden in [
            LOCAL_AGENT_ENCRYPTION_KEY,
            LOCAL_AUTH_SECRET_KEY,
            LOCAL_PG17_PASSWORD_KEY,
            LOCAL_INSTALLATION_ID_KEY,
            LOCAL_PERSONAL_TOKEN_KEY,
            LOCAL_OWNER_EMAIL_KEY,
            LOCAL_OWNER_PASSWORD_KEY,
            "local:anything",
            "paired:ws_123:token",
            "byok:openai",
            "",
            "../evil",
            &"a".repeat(129),
        ] {
            assert!(set_paired_workspace_token(&store, forbidden, "bad").is_err());
            assert!(get_paired_workspace_token(&store, forbidden).is_err());
            assert!(delete_paired_workspace_token(&store, forbidden).is_err());
            assert!(!has_paired_workspace_token(&store, forbidden));
        }

        assert_eq!(
            store.get_token(LOCAL_AGENT_ENCRYPTION_KEY).unwrap().as_deref(),
            Some(secrets.agent_encryption_key.expose())
        );

        delete_paired_workspace_token(&store, "ws_123").unwrap();
        assert!(!has_paired_workspace_token(&store, "ws_123"));
    }

    #[test]
    fn local_mode_connection_helpers_use_dedicated_keys_without_breaking_paired_validation() {
        let store = InMemoryTokenStore::default();
        assert_eq!(get_local_installation_id(&store).unwrap(), None);
        let id1 = ensure_local_installation_id(&store).unwrap();
        assert!(is_valid_installation_id(&id1));
        assert_eq!(get_local_installation_id(&store).unwrap(), Some(id1.clone()));
        assert_eq!(ensure_local_installation_id(&store).unwrap(), id1);
        assert!(store.has_token(LOCAL_INSTALLATION_ID_KEY));

        assert!(set_local_personal_token(&store, "   ").is_err());
        set_local_personal_token(&store, "oe_user_local_abc").unwrap();
        assert_eq!(
            get_local_personal_token(&store).unwrap(),
            Some("oe_user_local_abc".to_string())
        );
        delete_local_personal_token(&store).unwrap();
        assert_eq!(get_local_personal_token(&store).unwrap(), None);

        assert!(set_local_owner_email(&store, "  ").is_err());
        set_local_owner_email(&store, "local@owneverything.local").unwrap();
        assert_eq!(
            get_local_owner_email(&store).unwrap(),
            Some("local@owneverything.local".to_string())
        );
        delete_local_owner_email(&store).unwrap();
        assert_eq!(get_local_owner_email(&store).unwrap(), None);

        assert!(set_local_owner_password(&store, "").is_err());
        set_local_owner_password(&store, "super-long-csprng-password-12345").unwrap();
        let pw = get_local_owner_password(&store).unwrap().unwrap();
        assert_eq!(pw.expose(), "super-long-csprng-password-12345");
        assert_eq!(format!("{pw:?}"), "[REDACTED]");
        delete_local_owner_password(&store).unwrap();
        assert!(get_local_owner_password(&store).unwrap().is_none());
    }

    #[test]
    fn byok_provider_namespace_validation_isolates_credentials() {
        let store = InMemoryTokenStore::default();
        assert_eq!(validate_byok_provider_id("openai").unwrap(), "openai");
        assert_eq!(validate_byok_provider_id("anthropic-2").unwrap(), "anthropic-2");
        assert_eq!(byok_credential_key("gemini_api").unwrap(), "byok:gemini_api");

        for invalid in [
            "",
            "OpenAI",
            "1provider",
            "-provider",
            "byok:openai",
            "local:personal_token",
            "paired:ws1:token",
            "a:b",
            "../secret",
            "a/b",
            "a\\b",
            &"a".repeat(65),
        ] {
            assert!(validate_byok_provider_id(invalid).is_err());
            assert!(byok_credential_key(invalid).is_err());
        }

        assert!(set_byok_credential(&store, "openai", "  ").is_err());
        set_byok_credential(&store, "openai", "sk-test-12345").unwrap();
        let loaded = get_byok_credential(&store, "openai").unwrap().unwrap();
        assert_eq!(loaded.expose(), "sk-test-12345");
        delete_byok_credential(&store, "openai").unwrap();
        assert!(get_byok_credential(&store, "openai").unwrap().is_none());

        assert!(set_byok_credential(&store, "openai", "sk-test\n12345").is_err());
        assert!(set_byok_credential(&store, "openai", "sk-test\x0012345").is_err());
    }

    #[test]
    fn allowed_byok_providers_are_strictly_scoped() {
        use super::{ALLOWED_BYOK_PROVIDERS, validate_allowed_byok_provider_id};

        assert_eq!(ALLOWED_BYOK_PROVIDERS, &["anthropic", "openai", "google"]);
        for allowed in ALLOWED_BYOK_PROVIDERS {
            assert_eq!(validate_allowed_byok_provider_id(allowed).unwrap(), *allowed);
        }
        for rejected in [
            "",
            "anthropic-2",
            "gemini_api",
            "OpenAI",
            "azure",
            "openai ",
            "byok:openai",
        ] {
            assert!(validate_allowed_byok_provider_id(rejected).is_err());
        }
    }

    #[derive(Default)]
    struct CountingBackend {
        items: Mutex<HashMap<String, String>>,
        get_calls: AtomicUsize,
        set_calls: AtomicUsize,
        allow_legacy: bool,
        kind: Option<SecretStorageBackendKind>,
    }

    impl RawKeyringBackend for Arc<CountingBackend> {
        fn set_raw(&self, account: &str, secret: &str) -> Result<(), String> {
            self.set_calls.fetch_add(1, Ordering::SeqCst);
            self.items
                .lock()
                .unwrap()
                .insert(account.to_string(), secret.to_string());
            Ok(())
        }

        fn get_raw(&self, account: &str) -> Result<Option<String>, String> {
            self.get_calls.fetch_add(1, Ordering::SeqCst);
            Ok(self.items.lock().unwrap().get(account).cloned())
        }

        fn delete_raw(&self, account: &str) -> Result<(), String> {
            self.items.lock().unwrap().remove(account);
            Ok(())
        }

        fn supports_legacy_per_key_migration(&self) -> bool {
            self.allow_legacy
        }

        fn backend_kind(&self) -> SecretStorageBackendKind {
            self.kind.unwrap_or(SecretStorageBackendKind::OsKeychain)
        }
    }

    #[test]
    fn single_item_vault_caches_reads_and_never_creates_per_key_entries() {
        let backend = Arc::new(CountingBackend {
            allow_legacy: false,
            ..Default::default()
        });
        let store = VaultTokenStore::new(Arc::clone(&backend));

        let secrets = ensure_local_secrets(&store).unwrap();
        set_paired_workspace_token(&store, "ws_nmt", "oe_user_nmt").unwrap();
        set_paired_workspace_token(&store, "ws_oehq", "oe_user_oehq").unwrap();
        set_byok_credential(&store, "openai", "sk-test-vault").unwrap();

        {
            let map = backend.items.lock().unwrap();
            assert_eq!(map.len(), 1);
            assert!(map.contains_key(VAULT_ENTRY_KEY));
        }

        backend.get_calls.store(0, Ordering::SeqCst);
        let restarted = VaultTokenStore::new(Arc::clone(&backend));
        let loaded = get_local_secrets(&restarted).unwrap().unwrap();
        assert_eq!(loaded.pg_password.expose(), secrets.pg_password.expose());
        assert_eq!(loaded.auth_secret.expose(), secrets.auth_secret.expose());
        assert_eq!(
            get_paired_workspace_token(&restarted, "ws_nmt").unwrap().as_deref(),
            Some("oe_user_nmt")
        );
        assert_eq!(
            get_paired_workspace_token(&restarted, "ws_oehq").unwrap().as_deref(),
            Some("oe_user_oehq")
        );
        assert_eq!(get_paired_workspace_token(&restarted, "ws_missing").unwrap(), None);
        assert_eq!(
            get_byok_credential(&restarted, "openai").unwrap().unwrap().expose(),
            "sk-test-vault"
        );
        assert_eq!(get_byok_credential(&restarted, "anthropic").unwrap(), None);
        assert_eq!(backend.get_calls.load(Ordering::SeqCst), 1);

        delete_paired_workspace_token(&restarted, "ws_nmt").unwrap();
        assert_eq!(get_paired_workspace_token(&restarted, "ws_nmt").unwrap(), None);
        assert!(restarted.get_token(VAULT_ENTRY_KEY).is_err());
        assert!(restarted.set_token("vault:v2", "nope").is_err());
    }

    #[test]
    fn single_item_vault_skips_legacy_per_key_probing_when_disabled() {
        let backend = Arc::new(CountingBackend {
            allow_legacy: false,
            kind: Some(SecretStorageBackendKind::LocalFile),
            ..Default::default()
        });
        backend
            .items
            .lock()
            .unwrap()
            .insert("paired:ws_1:token".to_string(), "should-not-probe".to_string());

        let store = VaultTokenStore::new(Arc::clone(&backend));
        assert_eq!(get_paired_workspace_token(&store, "ws_1").unwrap(), None);
        assert_eq!(get_byok_credential(&store, "openai").unwrap(), None);
        // Only the single vault:v1 read occurred — zero per-key legacy probes!
        assert_eq!(backend.get_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn single_item_vault_migrates_legacy_entries_when_enabled() {
        let backend = Arc::new(CountingBackend {
            allow_legacy: true,
            ..Default::default()
        });
        {
            let mut map = backend.items.lock().unwrap();
            map.insert("paired:ws_1:token".to_string(), "oe_user_legacy_1".to_string());
            map.insert("byok:openai".to_string(), "sk-legacy-openai".to_string());
        }

        let migrating = VaultTokenStore::new(Arc::clone(&backend));
        assert_eq!(
            get_paired_workspace_token(&migrating, "ws_1").unwrap().as_deref(),
            Some("oe_user_legacy_1")
        );
        assert_eq!(
            get_byok_credential(&migrating, "openai").unwrap().unwrap().expose(),
            "sk-legacy-openai"
        );
        {
            let map = backend.items.lock().unwrap();
            assert_eq!(map.len(), 1);
            assert!(map.contains_key(VAULT_ENTRY_KEY));
        }

        backend.get_calls.store(0, Ordering::SeqCst);
        let next_boot = VaultTokenStore::new(Arc::clone(&backend));
        assert_eq!(
            get_paired_workspace_token(&next_boot, "ws_1").unwrap().as_deref(),
            Some("oe_user_legacy_1")
        );
        assert_eq!(get_byok_credential(&next_boot, "google").unwrap(), None);
        assert_eq!(backend.get_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn single_item_vault_fails_closed_on_corrupted_payload() {
        let backend = Arc::new(CountingBackend::default());
        backend
            .items
            .lock()
            .unwrap()
            .insert(VAULT_ENTRY_KEY.to_string(), "not-json".to_string());
        let store = VaultTokenStore::new(backend);
        assert!(store.get_token("paired:ws_1:token").is_err());
        assert!(store.set_token("paired:ws_1:token", "new").is_err());
    }

    #[test]
    fn file_vault_backend_enforces_permissions_symlink_hardlink_and_atomic_persistence() {
        let dir = make_test_dir("file-vault");
        let vault_path = dir.join(LOCAL_FILE_VAULT_FILENAME);
        let stale_tmp = dir.join(format!(".{LOCAL_FILE_VAULT_FILENAME}.99999.stale.tmp"));
        fs::write(&stale_tmp, "stale").unwrap();

        // Production FileVaultBackend::new refuses paths inside std::env::temp_dir()
        assert!(FileVaultBackend::new(&dir).is_err());

        let backend = FileVaultBackend::new_for_test(vault_path.clone()).unwrap();
        assert!(!stale_tmp.exists(), "stale temp files must be swept on boot");

        let store = VaultTokenStore::new(backend);
        // Empty read returns None and must NOT create the file
        assert_eq!(get_paired_workspace_token(&store, "ws_1").unwrap(), None);
        assert!(!vault_path.exists());

        set_paired_workspace_token(&store, "ws_1", "oe_user_file_1").unwrap();
        set_byok_credential(&store, "anthropic", "sk-ant-file").unwrap();
        assert!(vault_path.is_file());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&vault_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);

            // Loose permissions get tightened back to 0600 on read
            fs::set_permissions(&vault_path, fs::Permissions::from_mode(0o644)).unwrap();
            let reopened =
                VaultTokenStore::new(FileVaultBackend::new_for_test(vault_path.clone()).unwrap());
            assert_eq!(
                get_paired_workspace_token(&reopened, "ws_1").unwrap().as_deref(),
                Some("oe_user_file_1")
            );
            let repaired = fs::metadata(&vault_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(repaired, 0o600);

            // Hard link is rejected fail-closed
            let hardlink = dir.join("hardlink.json");
            fs::hard_link(&vault_path, &hardlink).unwrap();
            let hl_store =
                VaultTokenStore::new(FileVaultBackend::new_for_test(vault_path.clone()).unwrap());
            assert!(get_paired_workspace_token(&hl_store, "ws_1").is_err());
            fs::remove_file(&hardlink).unwrap();

            // Symlink at target path is rejected fail-closed
            let real_target = dir.join("target.json");
            fs::rename(&vault_path, &real_target).unwrap();
            std::os::unix::fs::symlink(&real_target, &vault_path).unwrap();
            let sym_store =
                VaultTokenStore::new(FileVaultBackend::new_for_test(vault_path.clone()).unwrap());
            assert!(get_paired_workspace_token(&sym_store, "ws_1").is_err());
            assert!(set_paired_workspace_token(&sym_store, "ws_2", "nope").is_err());
            fs::remove_file(&vault_path).unwrap();
            fs::rename(&real_target, &vault_path).unwrap();
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn macos_backend_decision_enforces_three_tiers_and_anti_downgrade_pin() {
        let unsigned = MacOsSigningInfo {
            has_valid_team_id: false,
            is_adhoc: true,
            team_id: None,
            dp_access_group: None,
            inspection_error: None,
        };
        let signed_no_dp = MacOsSigningInfo {
            has_valid_team_id: true,
            is_adhoc: false,
            team_id: Some("6T8Q93Z6SU".to_string()),
            dp_access_group: None,
            inspection_error: None,
        };
        let signed_with_dp = MacOsSigningInfo {
            has_valid_team_id: true,
            is_adhoc: false,
            team_id: Some("6T8Q93Z6SU".to_string()),
            dp_access_group: Some("6T8Q93Z6SU.com.owneverything.desktop".to_string()),
            inspection_error: None,
        };
        let inspect_err = MacOsSigningInfo {
            inspection_error: Some("SecCodeCopySelf failed".to_string()),
            ..Default::default()
        };

        // Debug builds always select local file vault
        assert_eq!(
            decide_macos_backend(true, None, &unsigned),
            MacOsBackendDecision::SelectFileVault
        );
        assert_eq!(
            decide_macos_backend(
                true,
                Some(SecretStorageBackendKind::DataProtectionKeychain),
                &signed_with_dp
            ),
            MacOsBackendDecision::SelectFileVault
        );

        // Release builds: 3 tiers
        assert_eq!(
            decide_macos_backend(false, None, &unsigned),
            MacOsBackendDecision::SelectFileVault
        );
        assert_eq!(
            decide_macos_backend(false, None, &signed_no_dp),
            MacOsBackendDecision::SelectSignedOsKeychain
        );
        assert_eq!(
            decide_macos_backend(false, None, &signed_with_dp),
            MacOsBackendDecision::SelectDataProtectionKeychain {
                access_group: "6T8Q93Z6SU.com.owneverything.desktop".to_string(),
            }
        );

        // Anti-downgrade pins fail closed
        assert!(matches!(
            decide_macos_backend(false, Some(SecretStorageBackendKind::OsKeychain), &unsigned),
            MacOsBackendDecision::FailClosed {
                state: SecretStorageState::RecoveryRequired,
                ..
            }
        ));
        assert!(matches!(
            decide_macos_backend(
                false,
                Some(SecretStorageBackendKind::DataProtectionKeychain),
                &signed_no_dp
            ),
            MacOsBackendDecision::FailClosed {
                state: SecretStorageState::RecoveryRequired,
                ..
            }
        ));

        // Signing inspection error fails closed instead of classifying as unsigned
        assert!(matches!(
            decide_macos_backend(false, None, &inspect_err),
            MacOsBackendDecision::FailClosed {
                state: SecretStorageState::Unavailable,
                ..
            }
        ));
    }

    #[test]
    fn upward_file_to_keychain_migration_handles_empty_subset_and_divergent_conflicts() {
        let dir = make_test_dir("upward-mig");
        let vault_path = dir.join(LOCAL_FILE_VAULT_FILENAME);
        let file_backend = FileVaultBackend::new_for_test(vault_path.clone()).unwrap();
        let file_store = VaultTokenStore::new(FileVaultBackend::new_for_test(vault_path.clone()).unwrap());
        set_paired_workspace_token(&file_store, "ws_a", "oe_user_a").unwrap();
        set_byok_credential(&file_store, "openai", "sk-openai-1").unwrap();

        // 1. Empty destination -> Migrated
        let dest_backend = Arc::new(CountingBackend {
            allow_legacy: false,
            kind: Some(SecretStorageBackendKind::DataProtectionKeychain),
            ..Default::default()
        });
        let dest_store = VaultTokenStore::new(Arc::clone(&dest_backend));
        let outcome = migrate_file_vault_to_keychain(&file_backend, &dest_store).unwrap();
        assert_eq!(
            outcome,
            FileToKeychainMigrationOutcome::Migrated {
                source_path: vault_path.clone(),
            }
        );
        assert_eq!(
            get_paired_workspace_token(&dest_store, "ws_a").unwrap().as_deref(),
            Some("oe_user_a")
        );

        // 2. Identical/subset destination -> SubsetCleanup
        let outcome2 = migrate_file_vault_to_keychain(&file_backend, &dest_store).unwrap();
        assert_eq!(
            outcome2,
            FileToKeychainMigrationOutcome::SubsetCleanup {
                source_path: vault_path.clone(),
            }
        );

        // 3. Divergent destination -> DivergentConflict (neither overwritten nor deleted)
        set_paired_workspace_token(&dest_store, "ws_a", "oe_user_different").unwrap();
        let outcome3 = migrate_file_vault_to_keychain(&file_backend, &dest_store).unwrap();
        assert!(matches!(
            outcome3,
            FileToKeychainMigrationOutcome::DivergentConflict { .. }
        ));
        assert!(vault_path.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    struct MockLegacyReader {
        items: HashMap<String, String>,
        cancel_on_key: Option<String>,
    }

    impl LegacyKeyringReader for MockLegacyReader {
        fn read_legacy_raw(&self, account: &str) -> Result<Option<String>, LegacyReadError> {
            if self.cancel_on_key.as_deref() == Some(account) {
                return Err(LegacyReadError::UserCancelled("Denied by user".to_string()));
            }
            Ok(self.items.get(account).cloned())
        }
    }

    #[test]
    fn legacy_importer_handles_consolidated_partial_cancelled_and_conflicting_trios() {
        let inst_id = generate_installation_id().unwrap();
        let pg_pw = generate_base64url_secret(32).unwrap();
        let auth_sec = generate_base64url_secret(48).unwrap();
        let enc_key = generate_base64_key(32).unwrap();

        // 1. Partially migrated legacy Keychain (vault:v1 has BYOK, per-key items still hold Local trio + ws token)
        let mut vault_entries = BTreeMap::new();
        vault_entries.insert("byok:openai".to_string(), "sk-legacy-oai".to_string());
        let vault_json = serde_json::json!({
            "version": 1,
            "entries": vault_entries,
        })
        .to_string();

        let mut legacy_items = HashMap::new();
        legacy_items.insert(VAULT_ENTRY_KEY.to_string(), vault_json);
        legacy_items.insert(LOCAL_PG17_PASSWORD_KEY.to_string(), pg_pw.expose().to_string());
        legacy_items.insert(LOCAL_AUTH_SECRET_KEY.to_string(), auth_sec.expose().to_string());
        legacy_items.insert(LOCAL_AGENT_ENCRYPTION_KEY.to_string(), enc_key.expose().to_string());
        legacy_items.insert(LOCAL_INSTALLATION_ID_KEY.to_string(), inst_id.clone());
        legacy_items.insert("paired:ws_prod:token".to_string(), "oe_user_prod_1".to_string());

        let reader = MockLegacyReader {
            items: legacy_items.clone(),
            cancel_on_key: None,
        };
        let dest_backend = Arc::new(CountingBackend {
            allow_legacy: false,
            kind: Some(SecretStorageBackendKind::LocalFile),
            ..Default::default()
        });
        let active = VaultTokenStore::new(Arc::clone(&dest_backend));

        let res = import_legacy_keychain_into_store(
            &reader,
            &active,
            &["ws_prod".to_string()],
            None,
        )
        .unwrap();
        assert_eq!(res.imported_keys, 6);
        assert!(res.has_local_secrets);
        assert_eq!(res.imported_installation_id.as_deref(), Some(inst_id.as_str()));
        assert_eq!(
            get_paired_workspace_token(&active, "ws_prod").unwrap().as_deref(),
            Some("oe_user_prod_1")
        );
        assert_eq!(
            get_byok_credential(&active, "openai").unwrap().unwrap().expose(),
            "sk-legacy-oai"
        );

        // 2. User cancellation fails cleanly without mutating active store
        let cancel_reader = MockLegacyReader {
            items: legacy_items.clone(),
            cancel_on_key: Some(VAULT_ENTRY_KEY.to_string()),
        };
        let empty_dest = VaultTokenStore::new(Arc::new(CountingBackend::default()));
        let cancel_err = import_legacy_keychain_into_store(&cancel_reader, &empty_dest, &[], None)
            .unwrap_err();
        assert!(cancel_err.contains("Denied"));
        assert!(!has_local_secrets(&empty_dest));

        // 3. Partial Local Mode trio is rejected fail-closed
        let mut partial_items = HashMap::new();
        partial_items.insert(LOCAL_PG17_PASSWORD_KEY.to_string(), pg_pw.expose().to_string());
        let partial_reader = MockLegacyReader {
            items: partial_items,
            cancel_on_key: None,
        };
        assert!(import_legacy_keychain_into_store(&partial_reader, &empty_dest, &[], None).is_err());

        // 4. Conflicting existing Local Mode trio is rejected fail-closed
        let other_dest = VaultTokenStore::new(Arc::new(CountingBackend::default()));
        let _other_secrets = ensure_local_secrets(&other_dest).unwrap();
        assert!(
            import_legacy_keychain_into_store(&reader, &other_dest, &["ws_prod".to_string()], None)
                .is_err()
        );

        // 5. Conflicting existing config installation ID is rejected fail-closed
        let other_id = generate_installation_id().unwrap();
        assert!(
            import_legacy_keychain_into_store(
                &reader,
                &empty_dest,
                &["ws_prod".to_string()],
                Some(&other_id)
            )
            .is_err()
        );

        // 6. UnavailableTokenStore fails closed
        let unavail = UnavailableTokenStore::new(
            SecretStorageBackendKind::DataProtectionKeychain,
            SecretStorageState::Unavailable,
            "Locked".to_string(),
        );
        assert!(!unavail.is_available());
        assert!(import_legacy_keychain_into_store(&reader, &unavail, &[], None).is_err());
    }

    #[test]
    fn per_key_credential_store_keeps_entries_bounded_and_migrates_legacy_vault() {
        let raw = Arc::new(CountingBackend::default());
        // Seed a legacy consolidated vault:v1 blob to verify one-time migration.
        let mut legacy_entries = BTreeMap::new();
        legacy_entries.insert(
            "paired:ws_legacy:token".to_string(),
            "oe_user_legacy_tok".to_string(),
        );
        legacy_entries.insert(
            "byok:anthropic".to_string(),
            "sk-ant-legacy-123".to_string(),
        );
        let payload = serde_json::json!({
            "version": 1,
            "entries": legacy_entries,
        })
        .to_string();
        raw.set_raw(VAULT_ENTRY_KEY, &payload).unwrap();

        let store = super::PerKeyCredentialStore::new(Arc::clone(&raw));
        assert_eq!(
            store.get_token("paired:ws_legacy:token").unwrap().as_deref(),
            Some("oe_user_legacy_tok")
        );
        assert_eq!(
            store.get_token("byok:anthropic").unwrap().as_deref(),
            Some("sk-ant-legacy-123")
        );
        // Legacy consolidated blob is removed after verified per-key migration.
        assert_eq!(raw.get_raw(VAULT_ENTRY_KEY).unwrap(), None);

        // Store many paired workspaces + BYOK keys; every single entry stays well under
        // Windows Credential Manager's ~2,560-byte UTF-16 credential blob ceiling.
        for i in 0..12 {
            let key = format!("paired:ws_{i}:token");
            let val = format!("oe_user_{i}_{}", "x".repeat(96));
            store.set_token(&key, &val).unwrap();
            assert_eq!(store.get_token(&key).unwrap().as_deref(), Some(val.as_str()));
        }
        assert_eq!(raw.get_raw(VAULT_ENTRY_KEY).unwrap(), None);
        let guard = raw.items.lock().unwrap();
        assert!(guard.len() >= 14);
        for (k, v) in guard.iter() {
            assert!(
                v.len() * 2 < 2560,
                "Raw credential '{k}' exceeded Windows UTF-16 blob ceiling"
            );
        }
        drop(guard);

        // Reserved vault keys remain rejected.
        assert!(store.set_token(VAULT_ENTRY_KEY, "bad").is_err());
        assert!(store.get_token("vault:v1").is_err());
        store.delete_token("paired:ws_0:token").unwrap();
        assert_eq!(store.get_token("paired:ws_0:token").unwrap(), None);
    }
}
