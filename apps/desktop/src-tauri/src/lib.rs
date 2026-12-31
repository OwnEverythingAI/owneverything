mod binary_resolver;
mod cloud_import;
mod ipc_policy;
mod keychain;
mod oauth;
mod pg_supervisor;
mod pg_upgrade;
mod sidecar;
mod updater;

use crate::binary_resolver::{
    resolve_login_shell_path, resolve_pg_binaries, validate_override_binary_path,
    validate_provider_id,
};
use crate::ipc_policy::{
    InlineWebviewBounds, WorkspaceNavigationPolicy, WorkspaceRouteTarget,
    assert_main_cockpit_caller, build_desktop_handoff_url, build_workspace_target_url,
    is_allowed_remote_navigation, normalize_local_origin, normalize_optional_https_origin,
    normalize_optional_https_origin_string, normalize_paired_origin, validate_external_https_url,
    validate_inline_bounds, validate_thread_rpc_method,
};
use crate::keychain::{
    ALLOWED_BYOK_PROVIDERS, LegacyImportResult, OsLegacyKeyringReader, SecretStorageBackendKind,
    SecretStorageState, SecretString, TokenStore, UnavailableTokenStore, delete_byok_credential,
    delete_paired_workspace_token, ensure_local_secrets, finalize_file_vault_migration_cleanup,
    generate_installation_id, get_byok_credential, get_local_installation_id,
    get_local_owner_email, get_local_owner_password, get_local_personal_token, get_local_secrets,
    get_paired_workspace_token, has_local_secrets, has_paired_workspace_token,
    import_legacy_keychain_into_store, initialize_platform_token_store, is_valid_installation_id,
    set_byok_credential, set_local_owner_email, set_local_owner_password,
    set_local_personal_token, set_paired_workspace_token, validate_allowed_byok_provider_id,
    validate_paired_workspace_id,
};
use crate::oauth::{
    ActiveOAuthFlow, OAUTH_FLOW_TIMEOUT, OAUTH_WEBVIEW_LABEL_PREFIX, OAuthCallbackOutcome,
    OAuthExchangeRequest, OAuthPairingStartResult, OAuthPairingStateEvent, StartOAuthPairingInput,
    await_oauth_callback, build_oauth_authorize_url, generate_flow_id, generate_pkce_pair,
    oauth_webview_label,
};
use crate::pg_supervisor::{
    DesktopLifecycleAction, DesktopRunEventKind, LocalModeConfig, PgClusterState, PgSupervisor,
    evaluate_run_event_policy, load_local_config, resolve_data_dir,
    resolve_or_initialize_local_secrets, save_local_config,
};
use crate::sidecar::{
    LocalCredentialsPayload, SidecarInitContext, SidecarSupervisor, SidecarWorkspacePayload,
};
pub use crate::sidecar::ScopedGrantedFolder;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tauri::menu::{
    Menu, MenuBuilder, MenuItem, MenuItemBuilder, MenuItemKind, PredefinedMenuItem, Submenu,
};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Rect, RunEvent, Size,
    State, WebviewUrl, Window,
};
use tauri_plugin_notification::NotificationExt;
use url::Url;

const LOCAL_WORKSPACE_WINDOW_LABEL: &str = "workspace-local";
const PENDING_HANDOFF_MAX_AGE: Duration = Duration::from_secs(55);
const SHUTDOWN_LOCAL_MODE_TIMEOUT: Duration = Duration::from_secs(7);
const SHUTDOWN_SIDECAR_TIMEOUT: Duration = Duration::from_secs(5);
const DESKTOP_EMBED_INIT_SCRIPT: &str = r#"(function(){
  var observing = false;
  function mark(){
    try {
      var el = document.documentElement;
      if (!el) return;
      var changed = false;
      if (el.dataset.oeDesktopEmbed !== "1") {
        el.dataset.oeDesktopEmbed = "1";
        changed = true;
      }
      if (el.dataset.oeDesktopThreadBridge !== "1") {
        el.dataset.oeDesktopThreadBridge = "1";
        changed = true;
      }
      if (changed) {
        window.dispatchEvent(new CustomEvent("oe-desktop-embed-change"));
      }
      if (!observing && typeof MutationObserver === "function") {
        observing = true;
        new MutationObserver(function(){
          var root = document.documentElement;
          if (!root) return;
          if (root.dataset.oeDesktopEmbed !== "1") {
            root.dataset.oeDesktopEmbed = "1";
          }
          if (root.dataset.oeDesktopThreadBridge !== "1") {
            root.dataset.oeDesktopThreadBridge = "1";
          }
        }).observe(el, { attributes: true, attributeFilter: ["data-oe-desktop-embed", "data-oe-desktop-thread-bridge"] });
      }
    } catch (_) {}
  }
  mark();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mark, { once: true });
  }
  window.addEventListener("load", mark, { once: true });
})();"#;
const DESKTOP_EMBED_REINFORCE_SCRIPT: &str =
    r#"try{var r=document.documentElement;if(r){var c=false;if(r.dataset.oeDesktopEmbed!=="1"){r.dataset.oeDesktopEmbed="1";c=true;}if(r.dataset.oeDesktopThreadBridge!=="1"){r.dataset.oeDesktopThreadBridge="1";c=true;}if(c){window.dispatchEvent(new CustomEvent("oe-desktop-embed-change"));}}}catch(_){}"#;
const NOTIFICATION_THREAD_COOLDOWN: Duration = Duration::from_secs(10);
const NOTIFICATION_APPROVAL_DEDUP_TTL: Duration = Duration::from_secs(300);
const MAX_NOTIFICATION_DEDUP_ENTRIES: usize = 256;

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPrefs {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub notify_on_completion: bool,
    #[serde(default = "default_true")]
    pub notify_on_failure: bool,
    #[serde(default)]
    pub notify_when_focused: bool,
}

impl Default for NotificationPrefs {
    fn default() -> Self {
        Self {
            enabled: true,
            notify_on_completion: true,
            notify_on_failure: true,
            notify_when_focused: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPrefsResponse {
    pub prefs: NotificationPrefs,
    pub keep_running_in_tray: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopConfig {
    #[serde(default)]
    workspaces: Vec<PairedWorkspaceRecord>,
    #[serde(default)]
    granted_folders: Vec<String>,
    #[serde(default)]
    scoped_granted_folders: Vec<ScopedGrantedFolder>,
    #[serde(default)]
    provider_overrides: HashMap<String, String>,
    #[serde(default)]
    notifications: NotificationPrefs,
    #[serde(default = "default_true")]
    keep_running_in_tray: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    local_installation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    secret_storage_backend: Option<SecretStorageBackendKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_cloud_pairing: Option<MigrateLocalToCloudResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unconfirmed_cloud_import_url: Option<String>,
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            workspaces: Vec::new(),
            granted_folders: Vec::new(),
            scoped_granted_folders: Vec::new(),
            provider_overrides: HashMap::new(),
            notifications: NotificationPrefs::default(),
            keep_running_in_tray: true,
            local_installation_id: None,
            secret_storage_backend: None,
            pending_cloud_pairing: None,
            unconfirmed_cloud_import_url: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairedWorkspaceRecord {
    id: String,
    name: String,
    base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    console_origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    oidc_origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct WorkspaceSyncState {
    workspace_id: String,
    connected: bool,
    last_sync_at: Option<String>,
    last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSummary {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub has_token: bool,
    pub connected: bool,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairWorkspaceInput {
    pub name: String,
    pub base_url: String,
    pub token: String,
}

impl fmt::Debug for PairWorkspaceInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairWorkspaceInput")
            .field("name", &self.name)
            .field("base_url", &self.base_url)
            .field("token", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveApprovalInput {
    pub workspace_id: String,
    pub approval_id: String,
    pub decision: String,
    pub expected_version: Option<u64>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalModeStatus {
    pub pending_cloud_pairing: Option<MigrateLocalToCloudResult>,
    pub unconfirmed_cloud_import_url: Option<String>,
    pub mode: String,
    pub initialized: bool,
    pub pg_running: bool,
    pub pg_port: Option<u16>,
    pub local_origin: Option<String>,
    pub mcp_url: Option<String>,
    pub node_running: bool,
    pub has_local_keys: bool,
    pub data_dir: String,
    pub secret_storage_backend: SecretStorageBackendKind,
    pub secret_storage_state: SecretStorageState,
    pub secret_storage_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SecretStorageRecoveryResetResult {
    pub ok: bool,
    pub relaunch_required: bool,
    pub message: String,
    pub status: LocalModeStatus,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrateLocalToCloudInput {
    pub cloud_api_url: String,
    pub workspace_id: String,
    pub cloud_auth_token: String,
    pub owner_email: String,
    pub owner_password: String,
    pub workspace_name: Option<String>,
}

impl fmt::Debug for MigrateLocalToCloudInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MigrateLocalToCloudInput")
            .field("cloud_api_url", &self.cloud_api_url)
            .field("workspace_id", &self.workspace_id)
            .field("cloud_auth_token", &"[REDACTED]")
            .field("owner_email", &self.owner_email)
            .field("owner_password", &"[REDACTED]")
            .field("workspace_name", &self.workspace_name)
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MigrateLocalToCloudResult {
    pub pairing_required: bool,
    pub ok: bool,
    pub workspace_id: String,
    pub workspace_url: String,
    pub organization_id: String,
}

#[derive(Debug, Clone, Default)]
struct LocalRuntimeState {
    node_running: bool,
    local_origin: Option<String>,
    mcp_url: Option<String>,
    external_database_url: Option<SecretString>,
    session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstanceLockError {
    AlreadyRunning(PathBuf),
    Io(String),
}

impl fmt::Display for InstanceLockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AlreadyRunning(path) => {
                write!(
                    f,
                    "OwnEverything Desktop is already running (lock held at '{}')",
                    path.display()
                )
            }
            Self::Io(msg) => write!(f, "Instance lock error: {msg}"),
        }
    }
}

impl std::error::Error for InstanceLockError {}

pub struct InstanceLockGuard {
    _file: File,
    #[allow(dead_code)]
    path: PathBuf,
}

#[cfg(unix)]
impl Drop for InstanceLockGuard {
    fn drop(&mut self) {
        use std::os::unix::io::AsRawFd;
        const LOCK_UN: std::ffi::c_int = 8;
        // SAFETY: `self._file.as_raw_fd()` is a valid open descriptor; explicit LOCK_UN
        // releases the advisory lock immediately even if a concurrent fork/exec briefly duped it.
        unsafe {
            let _ = flock(self._file.as_raw_fd(), LOCK_UN);
        }
    }
}

#[cfg(windows)]
impl Drop for InstanceLockGuard {
    fn drop(&mut self) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::UnlockFileEx;
        use windows_sys::Win32::System::IO::OVERLAPPED;
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        // SAFETY: `self._file.as_raw_handle()` is a valid open file handle owned by `self._file`.
        unsafe {
            let _ = UnlockFileEx(self._file.as_raw_handle(), 0, 1, 0, &mut overlapped);
        }
    }
}

#[cfg(unix)]
unsafe extern "C" {
    fn flock(fd: std::ffi::c_int, operation: std::ffi::c_int) -> std::ffi::c_int;
}

pub fn resolve_instance_lock_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("desktop.lock")
}

pub fn acquire_instance_lock(lock_path: &Path) -> Result<InstanceLockGuard, InstanceLockError> {
    if let Some(parent) = lock_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| InstanceLockError::Io(format!("Failed to create lock dir: {e}")))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }

    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(lock_path)
        .map_err(|e| InstanceLockError::Io(format!("Failed to open lockfile: {e}")))?;

    #[cfg(unix)]
    {
        use std::os::unix::io::AsRawFd;
        const LOCK_EX: std::ffi::c_int = 2;
        const LOCK_NB: std::ffi::c_int = 4;
        // SAFETY: `file.as_raw_fd()` is an open file descriptor owned by `file`.
        let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::WouldBlock {
                return Err(InstanceLockError::AlreadyRunning(lock_path.to_path_buf()));
            }
            return Err(InstanceLockError::Io(format!("flock failed: {err}")));
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::ERROR_LOCK_VIOLATION;
        use windows_sys::Win32::Storage::FileSystem::{
            LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY, LockFileEx,
        };
        use windows_sys::Win32::System::IO::OVERLAPPED;
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        // SAFETY: `file.as_raw_handle()` is a valid open file handle owned by `file`.
        let ok = unsafe {
            LockFileEx(
                file.as_raw_handle(),
                LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                0,
                1,
                0,
                &mut overlapped,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(ERROR_LOCK_VIOLATION as i32) {
                return Err(InstanceLockError::AlreadyRunning(lock_path.to_path_buf()));
            }
            return Err(InstanceLockError::Io(format!("LockFileEx failed: {err}")));
        }
    }

    let _ = file.set_len(0);
    let _ = file.seek(SeekFrom::Start(0));
    let _ = writeln!(file, "{}", std::process::id());
    let _ = file.flush();

    Ok(InstanceLockGuard {
        _file: file,
        path: lock_path.to_path_buf(),
    })
}

#[cfg(target_os = "macos")]
fn terminate_keep_awake_child(mut child: std::process::Child) {
    let _ = child.kill();
    match child.try_wait() {
        Ok(Some(_)) | Err(_) => {}
        Ok(None) => {
            let _ = std::thread::Builder::new()
                .name("oe-keepawake-reap".to_string())
                .spawn(move || {
                    let _ = child.wait();
                });
        }
    }
}

#[derive(Default)]
pub struct KeepAwakeManager {
    child: Mutex<Option<std::process::Child>>,
}

impl KeepAwakeManager {
    pub fn sync_active_turns(&self, active_turns: usize) -> bool {
        #[cfg(target_os = "macos")]
        {
            use std::process::{Command, Stdio};

            let taken_to_kill = {
                let Ok(mut guard) = self.child.lock() else {
                    return false;
                };
                if let Some(existing) = guard.as_mut()
                    && let Ok(Some(_)) = existing.try_wait()
                {
                    *guard = None;
                }

                if active_turns > 0 {
                    if guard.is_none()
                        && let Ok(child) = Command::new("/usr/bin/caffeinate")
                            .args(["-i", "-w", &std::process::id().to_string()])
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .spawn()
                    {
                        *guard = Some(child);
                    }
                    return guard.is_some();
                }
                guard.take()
            };

            if let Some(existing) = taken_to_kill {
                terminate_keep_awake_child(existing);
            }
            false
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = active_turns;
            false
        }
    }

    pub fn is_active(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            let Ok(mut guard) = self.child.lock() else {
                return false;
            };
            if let Some(existing) = guard.as_mut()
                && let Ok(Some(_)) = existing.try_wait()
            {
                *guard = None;
            }
            guard.is_some()
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }
}

impl Drop for KeepAwakeManager {
    fn drop(&mut self) {
        self.sync_active_turns(0);
    }
}

pub fn detect_wall_clock_wake_jump(
    prev_instant: Instant,
    prev_sys: SystemTime,
    now_instant: Instant,
    now_sys: SystemTime,
    threshold: Duration,
) -> Option<Duration> {
    let wall_elapsed = now_sys.duration_since(prev_sys).unwrap_or(Duration::ZERO);
    let mono_elapsed = now_instant.saturating_duration_since(prev_instant);
    if wall_elapsed > mono_elapsed.saturating_add(threshold) {
        Some(wall_elapsed - mono_elapsed)
    } else {
        None
    }
}

pub fn evaluate_desktop_run_event_policy(
    event: DesktopRunEventKind,
    local_mode_active: bool,
    active_turns: usize,
    keep_running_in_tray: bool,
    has_paired_workspaces: bool,
    explicit_quit: bool,
    tray_available: bool,
) -> DesktopLifecycleAction {
    let keep_alive =
        local_mode_active || active_turns > 0 || (keep_running_in_tray && has_paired_workspaces);
    evaluate_run_event_policy(event, keep_alive, explicit_quit, tray_available)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotificationKind {
    Attention,
    Completed,
    Failed,
}

impl NotificationKind {
    fn from_str(raw: &str) -> Self {
        match raw {
            "completed" => Self::Completed,
            "failed" => Self::Failed,
            _ => Self::Attention,
        }
    }
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'+' | b'/' | b'=')
}

fn is_path_end_delimiter(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, ')' | ']' | '}' | '"' | '\'' | ',' | ';')
}

fn consume_path_len(rest: &str) -> usize {
    for (idx, ch) in rest.char_indices() {
        if is_path_end_delimiter(ch) {
            return idx;
        }
    }
    rest.len()
}

fn match_stack_frame_len(rest: &str) -> Option<usize> {
    if !rest.starts_with("at") {
        return None;
    }
    let after_at = &rest[2..];
    let ws_len = after_at
        .char_indices()
        .take_while(|(_, ch)| matches!(ch, ' ' | '\t'))
        .last()
        .map(|(idx, ch)| idx + ch.len_utf8())?;
    let body = &after_at[ws_len..];

    if body
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file:"))
    {
        let end = consume_path_len(body);
        if end > 5 {
            return Some(2 + ws_len + end);
        }
    }

    let trimmed_prefix_len = if body.starts_with("async ") {
        6
    } else if body.starts_with("new ") {
        4
    } else {
        0
    };
    let fn_and_rest = &body[trimmed_prefix_len..];

    // Direct location without parens: `at /Users/...:10:2` or `at src/main.rs:42:5`
    let first_tok_len = fn_and_rest
        .char_indices()
        .find(|(_, ch)| ch.is_whitespace() || matches!(ch, ')' | ',' | ';'))
        .map(|(idx, _)| idx)
        .unwrap_or(fn_and_rest.len());
    if first_tok_len > 0 {
        let tok = &fn_and_rest[..first_tok_len];
        let looks_like_source_loc = (tok.contains('/') || tok.contains('\\'))
            && tok.contains(':')
            && tok.chars().any(|c| c.is_ascii_digit());
        if looks_like_source_loc {
            return Some(2 + ws_len + trimmed_prefix_len + first_tok_len);
        }
    }

    // Standard `at <fn> (<location>)` frame
    let mut fn_chars = fn_and_rest.char_indices();
    let mut saw_fn_char = false;
    let mut paren_start = None;
    for (idx, ch) in &mut fn_chars {
        if matches!(ch, '\n' | '\r') {
            break;
        }
        if ch == '(' && saw_fn_char {
            paren_start = Some(idx);
            break;
        }
        if ch.is_whitespace() {
            let after_ws = &fn_and_rest[idx..];
            if saw_fn_char && after_ws.starts_with(" (") {
                paren_start = Some(idx + 1);
            }
            break;
        }
        saw_fn_char = true;
    }

    if let Some(open_idx) = paren_start
        && open_idx <= 120
    {
        let inside_and_after = &fn_and_rest[open_idx + 1..];
        if let Some(close_rel) = inside_and_after
            .char_indices()
            .take_while(|(idx, ch)| *idx <= 256 && !matches!(ch, '\n' | '\r'))
            .find(|(_, ch)| *ch == ')')
            .map(|(idx, _)| idx)
        {
            let inside = &inside_and_after[..close_rel];
            let looks_like_frame_loc = inside.contains('/')
                || inside.contains('\\')
                || inside.contains("file:")
                || inside.contains("node:")
                || inside.contains("<anonymous>")
                || (inside.contains(':') && inside.chars().any(|c| c.is_ascii_digit()));
            if looks_like_frame_loc {
                return Some(2 + ws_len + trimmed_prefix_len + open_idx + 1 + close_rel + 1);
            }
        }
    }

    None
}

fn match_filesystem_path_len(rest: &str) -> Option<usize> {
    const UNIX_PREFIXES: &[&str] = &[
        "/Users/",
        "/home/",
        "/private/",
        "/var/",
        "/tmp/",
        "/etc/",
        "/opt/",
        "/Library/",
        "/Applications/",
        "/Volumes/",
        "/System/",
        "/usr/",
        "~/",
    ];

    let after_file_scheme = if rest
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file://"))
    {
        (&rest[7..], 7usize)
    } else {
        (rest, 0usize)
    };
    let (candidate, scheme_len) = after_file_scheme;

    let mut chars = candidate.chars();
    let is_win_drive = matches!(
        (chars.next(), chars.next(), chars.next()),
        (Some(d), Some(':'), Some('\\' | '/')) if d.is_ascii_alphabetic()
    );
    let is_unc = candidate.starts_with("\\\\")
        && candidate[2..]
            .chars()
            .next()
            .is_some_and(|c| !c.is_whitespace() && c != '\\');
    let is_unix_root = UNIX_PREFIXES.iter().any(|p| candidate.starts_with(p));
    let is_slash_win_drive = scheme_len > 0
        && candidate.starts_with('/')
        && {
            let mut c = candidate[1..].chars();
            matches!(
                (c.next(), c.next(), c.next()),
                (Some(d), Some(':'), Some('/' | '\\')) if d.is_ascii_alphabetic()
            )
        };

    if is_win_drive || is_unc || is_unix_root || is_slash_win_drive {
        let path_len = consume_path_len(candidate);
        if path_len > 0 {
            return Some(scheme_len + path_len);
        }
    }

    None
}

fn redact_stack_frames_and_paths(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    let mut prev_ch: Option<char> = None;

    while i < input.len() {
        let rest = &input[i..];
        let at_word_start = prev_ch.is_none_or(char::is_whitespace);
        if at_word_start && let Some(frame_len) = match_stack_frame_len(rest) {
            out.push_str("[REDACTED]");
            i += frame_len;
            prev_ch = Some(']');
            continue;
        }

        let at_path_boundary = prev_ch.is_none_or(|c| {
            c.is_whitespace() || matches!(c, '(' | '[' | '{' | '\'' | '"' | '=' | ',' | ':' | ';')
        });
        if at_path_boundary && let Some(path_len) = match_filesystem_path_len(rest) {
            out.push_str("[REDACTED]");
            i += path_len;
            prev_ch = Some(']');
            continue;
        }

        if let Some(ch) = rest.chars().next() {
            out.push(ch);
            i += ch.len_utf8();
            prev_ch = Some(ch);
        } else {
            break;
        }
    }

    out
}

fn redact_token_prefixes(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;

    while i < bytes.len() {
        let rest = &input[i..];
        let matched_prefix = if rest.starts_with("oe_user_") {
            Some(("oe_user_", false))
        } else if rest.starts_with("oe_run_") {
            Some(("oe_run_", false))
        } else if rest.starts_with("sk-") {
            Some(("sk-", false))
        } else {
            rest.get(..7)
                .filter(|prefix| prefix.eq_ignore_ascii_case("bearer "))
                .map(|bearer_prefix| (bearer_prefix, true))
        };

        if let Some((prefix, keep_bearer)) = matched_prefix {
            let mut end = i + prefix.len();
            while end < bytes.len() && is_token_char(bytes[end]) {
                end += 1;
            }
            if end > i + prefix.len() {
                if keep_bearer {
                    out.push_str("Bearer [REDACTED]");
                } else {
                    out.push_str("[REDACTED]");
                }
                i = end;
                continue;
            }
        }

        if let Some(ch) = rest.chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }

    out
}

fn collapse_whitespace(raw: &str) -> String {
    let mut collapsed = String::with_capacity(raw.len());
    let mut last_was_space = false;
    for ch in raw.chars() {
        let normalized = if ch.is_control() || ch.is_whitespace() {
            ' '
        } else {
            ch
        };
        if normalized == ' ' {
            if !last_was_space && !collapsed.is_empty() {
                collapsed.push(' ');
            }
            last_was_space = true;
        } else {
            collapsed.push(normalized);
            last_was_space = false;
        }
    }
    collapsed.trim().to_string()
}

pub fn sanitize_notification_body(raw: &str) -> String {
    let collapsed = collapse_whitespace(raw);
    let without_frames_or_paths = redact_stack_frames_and_paths(&collapsed);
    let redacted = redact_token_prefixes(&without_frames_or_paths);
    let trimmed = redacted.trim();
    let char_count = trimmed.chars().count();
    if char_count <= 140 {
        trimmed.to_string()
    } else {
        let mut clamped: String = trimmed.chars().take(137).collect();
        clamped.push_str("...");
        clamped
    }
}

fn dedup_ttl_for_key(key: &str) -> Duration {
    if key.starts_with("approval:") {
        NOTIFICATION_APPROVAL_DEDUP_TTL
    } else {
        NOTIFICATION_THREAD_COOLDOWN
    }
}

fn scoped_cooldown_key(kind: NotificationKind, key: &str) -> String {
    if let Some(tid) = key.strip_prefix("thread:")
        && !tid.starts_with("completed:")
        && !tid.starts_with("alert:")
    {
        let category = match kind {
            NotificationKind::Completed => "completed",
            NotificationKind::Failed | NotificationKind::Attention => "alert",
        };
        return format!("thread:{category}:{tid}");
    }
    key.to_string()
}

pub fn should_dispatch_os_notification(
    prefs: &NotificationPrefs,
    kind: NotificationKind,
    main_visible_and_focused: bool,
    dedup_key: Option<&str>,
    cooldowns: &mut HashMap<String, Instant>,
    now: Instant,
) -> bool {
    if !prefs.enabled {
        return false;
    }
    match kind {
        NotificationKind::Completed if !prefs.notify_on_completion => return false,
        NotificationKind::Failed if !prefs.notify_on_failure => return false,
        NotificationKind::Attention
        | NotificationKind::Completed
        | NotificationKind::Failed => {}
    }
    if main_visible_and_focused && !prefs.notify_when_focused {
        return false;
    }

    cooldowns.retain(|k, ts| now.saturating_duration_since(*ts) < dedup_ttl_for_key(k));

    if let Some(raw_key) = dedup_key.filter(|s| !s.is_empty()) {
        let key = scoped_cooldown_key(kind, raw_key);
        if let Some(prev) = cooldowns.get(&key)
            && now.saturating_duration_since(*prev) < dedup_ttl_for_key(&key)
        {
            return false;
        }
        while cooldowns.len() >= MAX_NOTIFICATION_DEDUP_ENTRIES {
            let Some(oldest_key) = cooldowns
                .iter()
                .min_by_key(|(_, ts)| *ts)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            cooldowns.remove(&oldest_key);
        }
        cooldowns.insert(key, now);
    }

    true
}

fn clear_thread_notification_cooldowns(
    cooldowns: &Mutex<HashMap<String, Instant>>,
    thread_id: Option<&str>,
) {
    let Ok(mut map) = cooldowns.lock() else {
        return;
    };
    match thread_id {
        Some(tid) if !tid.is_empty() => {
            map.remove(&format!("thread:{tid}"));
            map.remove(&format!("thread:completed:{tid}"));
            map.remove(&format!("thread:alert:{tid}"));
        }
        _ => {
            map.retain(|k, _| !k.starts_with("thread:"));
        }
    }
}

pub fn format_tray_status_label(
    active_turns: usize,
    keep_awake_active: bool,
    attention_count: usize,
) -> String {
    if active_turns > 0 {
        if keep_awake_active {
            format!("{active_turns} running · Stay awake")
        } else {
            format!("{active_turns} running")
        }
    } else if attention_count > 0 {
        format!("{attention_count} waiting on you")
    } else {
        "Idle".to_string()
    }
}

struct TrayMenuHandles {
    _tray: TrayIcon,
    status_item: MenuItem<tauri::Wry>,
}

struct PendingDesktopHandoff {
    exchange_url: String,
    handoff_token: SecretString,
    verifier: SecretString,
    created_at: Instant,
}

impl fmt::Debug for PendingDesktopHandoff {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PendingDesktopHandoff")
            .field("exchange_url", &self.exchange_url)
            .field("handoff_token", &"[REDACTED]")
            .field("verifier", &"[REDACTED]")
            .field("created_at", &self.created_at)
            .finish()
    }
}

pub struct AppState {
    config: Mutex<DesktopConfig>,
    sync_states: Mutex<HashMap<String, WorkspaceSyncState>>,
    local_runtime: Mutex<LocalRuntimeState>,
    local_mode_lock: tokio::sync::Mutex<()>,
    token_store: Arc<dyn TokenStore>,
    sidecar: SidecarSupervisor,
    pg_supervisor: PgSupervisor,
    keep_awake: KeepAwakeManager,
    #[allow(dead_code)]
    instance_lock: Mutex<Option<InstanceLockGuard>>,
    notification_cooldowns: Mutex<HashMap<String, Instant>>,
    attention_count: AtomicUsize,
    tray_handles: Mutex<Option<TrayMenuHandles>>,
    config_path: PathBuf,
    config_load_error: Option<String>,
    resource_dir: Option<PathBuf>,
    explicit_quit: AtomicBool,
    shutting_down: AtomicBool,
    migration_in_flight: AtomicBool,
    update_in_flight: AtomicBool,
    tray_available: AtomicBool,
    oauth_flow: Mutex<Option<ActiveOAuthFlow>>,
    workspace_policies: Mutex<HashMap<String, Arc<Mutex<WorkspaceNavigationPolicy>>>>,
    active_webview_sessions: Mutex<HashMap<String, String>>,
    pending_handoffs: Mutex<HashMap<String, PendingDesktopHandoff>>,
    active_handoff_verifiers: Arc<Mutex<HashMap<String, SecretString>>>,
}

#[cfg(any(debug_assertions, test))]
fn local_database_url_override() -> Option<String> {
    std::env::var("OWNEVERYTHING_LOCAL_DATABASE_URL")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

#[cfg(not(any(debug_assertions, test)))]
fn local_database_url_override() -> Option<String> {
    None
}

fn load_config_checked(path: &Path) -> Result<Option<DesktopConfig>, String> {
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str::<DesktopConfig>(&raw)
            .map(Some)
            .map_err(|e| format!("Corrupted desktop config '{}': {e}", path.display())),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!(
            "Failed to read desktop config '{}': {err}",
            path.display()
        )),
    }
}

#[cfg(test)]
fn load_config(path: &Path) -> DesktopConfig {
    load_config_checked(path).ok().flatten().unwrap_or_default()
}

#[cfg(unix)]
fn fsync_config_dir(dir: &Path) {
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
fn fsync_config_dir(_dir: &Path) {}

fn save_config(path: &Path, config: &DesktopConfig) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Desktop config path '{}' has no parent directory", path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create desktop config directory: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let json = serde_json::to_string_pretty(config)
        .map_err(|e| format!("Failed to serialize desktop config: {e}"))?;

    let mut rand_bytes = [0u8; 8];
    getrandom::fill(&mut rand_bytes).map_err(|e| format!("CSPRNG failure: {e}"))?;
    let rand_hex: String = rand_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("paired-desktop.json");
    let tmp_path = parent.join(format!(".{file_name}.{}.{rand_hex}.tmp", std::process::id()));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts
        .open(&tmp_path)
        .map_err(|e| format!("Failed to create temp desktop config: {e}"))?;
    let write_res = file
        .write_all(json.as_bytes())
        .and_then(|()| file.sync_all());
    drop(file);
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to write desktop config: {err}"));
    }
    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to replace desktop config atomically: {err}"));
    }
    fsync_config_dir(parent);
    Ok(())
}

fn ensure_config_writable(state: &AppState) -> Result<(), String> {
    if let Some(ref err) = state.config_load_error {
        return Err(format!(
            "Refusing to overwrite desktop configuration while recovery is needed: {err}"
        ));
    }
    Ok(())
}

fn save_state_config(state: &AppState, config: &DesktopConfig) -> Result<(), String> {
    ensure_config_writable(state)?;
    save_config(&state.config_path, config)
}

fn has_prior_threads_db_evidence(app_data_dir: &Path, data_dir: &Path) -> bool {
    for candidate in [app_data_dir.join("threads.db"), data_dir.join("threads.db")] {
        match fs::symlink_metadata(&candidate) {
            Ok(_) => return true,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            // Fail closed on inaccessible metadata so we never mint a conflicting ID.
            Err(_) => return true,
        }
    }
    false
}

/// Resolves the non-secret `local_installation_id` once during startup without
/// orphaning existing Local Mode bindings/grants on upgrade (ADR 0099).
/// Returns `true` if `config.local_installation_id` was populated and should be persisted.
fn resolve_startup_local_installation_id(
    config: &mut DesktopConfig,
    token_store: &dyn TokenStore,
    data_dir: &Path,
    app_data_dir: &Path,
) -> bool {
    if config
        .local_installation_id
        .as_deref()
        .is_some_and(is_valid_installation_id)
    {
        return false;
    }

    if token_store.is_available()
        && let Ok(Some(vault_id)) = get_local_installation_id(token_store)
        && is_valid_installation_id(&vault_id)
    {
        config.local_installation_id = Some(vault_id);
        return true;
    }

    let cluster_absent = matches!(
        crate::pg_supervisor::inspect_pg_cluster_state(data_dir),
        Ok(PgClusterState::Absent)
    );
    let has_prior_threads = has_prior_threads_db_evidence(app_data_dir, data_dir);

    // Defer minting if prior-install evidence exists or secret storage is unavailable,
    // so explicit legacy recovery can restore the original installation ID without conflict.
    if !token_store.is_available() || !cluster_absent || has_prior_threads {
        return false;
    }

    if let Ok(fresh_id) = generate_installation_id() {
        config.local_installation_id = Some(fresh_id);
        return true;
    }
    false
}

fn workspace_window_label(workspace_id: &str) -> String {
    let sanitized_id: String = workspace_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    format!("workspace-{sanitized_id}")
}

fn slugify_workspace_id(name: &str, origin: &Url) -> String {
    let host = origin.host_str().unwrap_or("workspace");
    let port = origin.port().map(|p| format!("-{p}")).unwrap_or_default();
    let raw = format!("{name}-{host}{port}");
    let mut slug: String = raw
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    while slug.contains("--") {
        slug = slug.replace("--", "-");
    }
    slug.trim_matches('-').chars().take(48).collect()
}

fn build_workspace_summaries(
    config: &DesktopConfig,
    sync_states: &HashMap<String, WorkspaceSyncState>,
    token_store: &dyn TokenStore,
) -> Vec<WorkspaceSummary> {
    config
        .workspaces
        .iter()
        .map(|ws| {
            let sync = sync_states.get(&ws.id);
            WorkspaceSummary {
                id: ws.id.clone(),
                name: ws.name.clone(),
                base_url: ws.base_url.clone(),
                has_token: has_paired_workspace_token(token_store, &ws.id),
                connected: sync.map(|s| s.connected).unwrap_or(false),
                last_sync_at: sync.and_then(|s| s.last_sync_at.clone()),
                last_error: sync.and_then(|s| s.last_error.clone()),
            }
        })
        .collect()
}

pub fn normalize_grant_member_id(member_id: Option<&str>) -> String {
    match member_id.map(str::trim) {
        None | Some("") | Some("paired-member") => String::new(),
        Some(other) => other.to_string(),
    }
}

pub fn scoped_grant_matches(
    grant: &ScopedGrantedFolder,
    workspace_id: &str,
    member_id: Option<&str>,
) -> bool {
    let ws = workspace_id.trim();
    if ws.is_empty() || grant.workspace_connection_id.trim() != ws {
        return false;
    }
    let grant_member = normalize_grant_member_id(Some(&grant.member_id));
    let query_member = normalize_grant_member_id(member_id);
    // Unresolved/placeholder grants ("", "paired-member") only match unresolved queries
    // and never wildcard-match an authenticated explicit member_id.
    grant_member == query_member
}

fn list_scoped_folder_paths(
    grants: &[ScopedGrantedFolder],
    workspace_id: &str,
    member_id: Option<&str>,
) -> Vec<String> {
    let mut out = Vec::new();
    for grant in grants {
        if scoped_grant_matches(grant, workspace_id, member_id) && !out.contains(&grant.path) {
            out.push(grant.path.clone());
        }
    }
    out
}

fn collect_sidecar_payloads(
    config: &DesktopConfig,
    token_store: &dyn TokenStore,
) -> (
    Vec<SidecarWorkspacePayload>,
    Vec<String>,
    Vec<ScopedGrantedFolder>,
) {
    let mut workspaces = Vec::new();
    for ws in &config.workspaces {
        if let Ok(Some(token)) = get_paired_workspace_token(token_store, &ws.id)
            && !token.trim().is_empty()
        {
            workspaces.push(SidecarWorkspacePayload {
                id: ws.id.clone(),
                name: ws.name.clone(),
                base_url: ws.base_url.clone(),
                token,
            });
        }
    }
    (
        workspaces,
        config.granted_folders.clone(),
        config.scoped_granted_folders.clone(),
    )
}

fn collect_local_credentials_payload(
    config: &DesktopConfig,
    token_store: &dyn TokenStore,
) -> Result<Option<LocalCredentialsPayload>, String> {
    let installation_id = if let Some(cfg_id) = config
        .local_installation_id
        .as_deref()
        .map(str::trim)
        .filter(|id| is_valid_installation_id(id))
    {
        Some(cfg_id.to_string())
    } else if token_store.is_available() {
        get_local_installation_id(token_store)?
            .map(|s| s.trim().to_string())
            .filter(|id| is_valid_installation_id(id))
    } else {
        None
    };

    let Some(installation_id) = installation_id else {
        return Ok(None);
    };

    let (personal_token, owner_email, owner_password) = if token_store.is_available() {
        (
            get_local_personal_token(token_store)?,
            get_local_owner_email(token_store)?,
            get_local_owner_password(token_store)?.map(|secret| secret.expose().to_string()),
        )
    } else {
        (None, None, None)
    };
    Ok(Some(LocalCredentialsPayload {
        installation_id,
        personal_token,
        owner_email,
        owner_password,
    }))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ByokCredentialStatus {
    pub provider_id: String,
    pub configured: bool,
    pub key_hint: Option<String>,
}

fn format_byok_key_hint(secret: &str) -> String {
    let trimmed = secret.trim();
    let count = trimmed.chars().count();
    if count < 12 {
        return "configured".to_string();
    }
    let prefix_len = if count >= 16 { 7 } else { 3 };
    let prefix: String = trimmed.chars().take(prefix_len).collect();
    let suffix: String = trimmed.chars().skip(count.saturating_sub(4)).collect();
    format!("{prefix}…{suffix}")
}

fn collect_byok_init_credentials(token_store: &dyn TokenStore) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for provider_id in ALLOWED_BYOK_PROVIDERS {
        if let Ok(Some(secret)) = get_byok_credential(token_store, provider_id) {
            map.insert((*provider_id).to_string(), secret.expose().to_string());
        }
    }
    map
}

fn collect_byok_credentials_map(token_store: &dyn TokenStore) -> HashMap<String, Option<String>> {
    let mut map = HashMap::new();
    for provider_id in ALLOWED_BYOK_PROVIDERS {
        let val = get_byok_credential(token_store, provider_id)
            .ok()
            .flatten()
            .map(|secret| secret.expose().to_string());
        map.insert((*provider_id).to_string(), val);
    }
    map
}

fn list_byok_credential_statuses(
    token_store: &dyn TokenStore,
) -> Result<Vec<ByokCredentialStatus>, String> {
    let mut statuses = Vec::with_capacity(ALLOWED_BYOK_PROVIDERS.len());
    for provider_id in ALLOWED_BYOK_PROVIDERS {
        let secret = get_byok_credential(token_store, provider_id)?;
        let (configured, key_hint) = match secret {
            Some(sec) => (true, Some(format_byok_key_hint(sec.expose()))),
            None => (false, None),
        };
        statuses.push(ByokCredentialStatus {
            provider_id: (*provider_id).to_string(),
            configured,
            key_hint,
        });
    }
    Ok(statuses)
}

fn build_sidecar_init_context(
    app_data_dir: PathBuf,
    data_dir: PathBuf,
    config: &DesktopConfig,
    token_store: &dyn TokenStore,
) -> SidecarInitContext {
    let (workspaces, granted_folders, scoped_granted_folders) =
        collect_sidecar_payloads(config, token_store);
    let local_credentials = collect_local_credentials_payload(config, token_store)
        .ok()
        .flatten();
    let byok_credentials = collect_byok_init_credentials(token_store);
    SidecarInitContext {
        app_data_dir,
        data_dir,
        provider_overrides: config.provider_overrides.clone(),
        workspaces,
        granted_folders,
        scoped_granted_folders,
        local_credentials,
        byok_credentials,
    }
}

fn persist_bootstrapped_local_credentials(
    token_store: &dyn TokenStore,
    result: &mut Value,
) -> Result<(), String> {
    let Some(creds) = result
        .as_object_mut()
        .and_then(|obj| obj.remove("bootstrappedLocalCredentials"))
    else {
        return Ok(());
    };

    if let Some(personal_token) = creds
        .get("personalToken")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        set_local_personal_token(token_store, personal_token)?;
    }

    if let Some(owner_email) = creds
        .get("ownerEmail")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        set_local_owner_email(token_store, owner_email)?;
    }

    if let Some(owner_password) = creds
        .get("ownerPassword")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        set_local_owner_password(token_store, owner_password)?;
    }

    Ok(())
}

fn build_local_mode_status(state: &AppState) -> LocalModeStatus {
    let pg_snapshot = state.pg_supervisor.snapshot();
    let cluster_res = state.pg_supervisor.inspect_cluster_state();
    let local_cfg = load_local_config(state.pg_supervisor.data_dir());
    let local_rt = state
        .local_runtime
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    let mode = if local_rt.node_running || pg_snapshot.running || local_cfg.mode == "local" {
        "local".to_string()
    } else {
        "paired".to_string()
    };

    let cluster_initialized = match &cluster_res {
        Ok(cluster_state) => cluster_state.is_initialized(),
        // Fail closed when data_dir cannot be inspected so UI never advertises fresh setup.
        Err(_) => true,
    };
    let initialized = cluster_initialized || local_rt.external_database_url.is_some();
    let store_available = state.token_store.is_available();
    let has_local_keys = store_available && has_local_secrets(state.token_store.as_ref());
    let has_installation_id = state
        .config
        .lock()
        .ok()
        .and_then(|c| c.local_installation_id.clone())
        .is_some_and(|id| is_valid_installation_id(&id))
        || (store_available
            && get_local_installation_id(state.token_store.as_ref())
                .ok()
                .flatten()
                .is_some_and(|id| is_valid_installation_id(&id)));

    let secret_storage_backend = state.token_store.backend_kind();
    let (secret_storage_state, secret_storage_message) = if let Some(ref cfg_err) =
        state.config_load_error
    {
        (
            SecretStorageState::RecoveryRequired,
            Some(format!(
                "Desktop configuration could not be loaded safely: {cfg_err}"
            )),
        )
    } else if !store_available {
        (
            state.token_store.storage_state(),
            state.token_store.availability_error(),
        )
    } else if let Err(ref cluster_err) = cluster_res {
        (SecretStorageState::Unavailable, Some(cluster_err.clone()))
    } else if initialized && (!has_local_keys || !has_installation_id) {
        (
            SecretStorageState::RecoveryRequired,
            Some(format!(
                "An existing Local Mode database was found at '{}', but its local secrets are not present in {}. Import your existing macOS Keychain secrets or reset secret storage recovery.",
                pg_snapshot.data_dir.display(),
                secret_storage_backend.display_label()
            )),
        )
    } else if has_local_keys {
        (SecretStorageState::Ready, None)
    } else {
        (SecretStorageState::Empty, None)
    };

    let (pending_cloud_pairing, unconfirmed_cloud_import_url) = state.config.lock()
        .map(|c| (c.pending_cloud_pairing.clone(), c.unconfirmed_cloud_import_url.clone()))
        .unwrap_or_default();
    LocalModeStatus {
        pending_cloud_pairing,
        unconfirmed_cloud_import_url,
        mode,
        initialized,
        pg_running: pg_snapshot.running,
        pg_port: pg_snapshot.port,
        local_origin: local_rt.local_origin,
        mcp_url: local_rt.mcp_url,
        node_running: local_rt.node_running,
        has_local_keys,
        data_dir: pg_snapshot.data_dir.to_string_lossy().into_owned(),
        secret_storage_backend,
        secret_storage_state,
        secret_storage_message,
    }
}

fn is_local_mode_active(state: &AppState) -> bool {
    let pg_running = state.pg_supervisor.is_running();
    let node_running = state
        .local_runtime
        .lock()
        .map(|r| r.node_running)
        .unwrap_or(false);
    pg_running || node_running
}

async fn sync_sidecar(state: &AppState) -> Result<(), String> {
    let (workspaces, granted_folders, scoped_granted_folders) = {
        let cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        collect_sidecar_payloads(&cfg, state.token_store.as_ref())
    };
    state
        .sidecar
        .sync_workspaces(&workspaces, &granted_folders, &scoped_granted_folders)
        .await
}

fn stop_local_workspace_rpc_timeout(shutting_down: bool) -> Duration {
    if shutting_down {
        Duration::from_secs(3)
    } else {
        Duration::from_secs(15)
    }
}

fn clear_local_runtime_state(state: &AppState) {
    if let Ok(mut rt) = state.local_runtime.lock() {
        rt.node_running = false;
        rt.local_origin = None;
        rt.mcp_url = None;
        rt.external_database_url = None;
        rt.session_id = None;
    }

    if let Ok(mut pending) = state.pending_handoffs.lock() {
        pending.remove("local");
    }
}

async fn stop_local_mode_inner<R: tauri::Runtime>(
    app: Option<&AppHandle<R>>,
    state: &AppState,
) -> Result<(), String> {
    if is_local_mode_active(state) {
        let timeout = stop_local_workspace_rpc_timeout(state.shutting_down.load(Ordering::SeqCst));
        let _ = state
            .sidecar
            .send_command_if_initialized("stop_local_workspace", serde_json::json!({}), timeout)
            .await;
    }

    state
        .pg_supervisor
        .stop_pg17_bounded(Duration::from_secs(10))
        .await?;

    clear_local_runtime_state(state);

    if let Some(app_handle) = app
        && !state.shutting_down.load(Ordering::SeqCst)
    {
        close_workspace_child_webview(app_handle, state, LOCAL_WORKSPACE_WINDOW_LABEL, true);
    }

    Ok(())
}

struct AtomicFlagGuard<'a> {
    flag: &'a AtomicBool,
}

impl<'a> AtomicFlagGuard<'a> {
    fn acquire(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self { flag })
    }
}

impl Drop for AtomicFlagGuard<'_> {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

async fn shutdown_all_services(state: &AppState) {
    state.shutting_down.store(true, Ordering::SeqCst);
    state.pg_supervisor.begin_shutdown();
    state.sidecar.begin_shutdown();
    if let Ok(mut guard) = state.oauth_flow.lock()
        && let Some(flow) = guard.take()
    {
        let _ = flow.cancel_tx.send(true);
    }
    state.keep_awake.sync_active_turns(0);

    let _ = tokio::time::timeout(SHUTDOWN_LOCAL_MODE_TIMEOUT, async {
        if is_local_mode_active(state) {
            let _ = state
                .sidecar
                .send_command_if_initialized(
                    "stop_local_workspace",
                    serde_json::json!({}),
                    Duration::from_secs(3),
                )
                .await;
            let _ = state
                .pg_supervisor
                .stop_pg17_bounded(Duration::from_secs(3))
                .await;
        }
    })
    .await;
    clear_local_runtime_state(state);

    // Always shut down the sidecar with an independent bounded budget even if Local Mode
    // cleanup timed out above.
    state
        .sidecar
        .shutdown_with_timeout(SHUTDOWN_SIDECAR_TIMEOUT)
        .await;
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetInlineWorkspaceViewInput {
    pub visible: bool,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub route: Option<WorkspaceRouteTarget>,
    #[serde(default)]
    pub bounds: Option<InlineWebviewBounds>,
}

fn logical_rect_from_bounds(bounds: &InlineWebviewBounds) -> Rect {
    Rect {
        position: Position::Logical(LogicalPosition::new(bounds.x, bounds.y)),
        size: Size::Logical(LogicalSize::new(bounds.width, bounds.height)),
    }
}

fn hide_workspace_child_webviews<R: tauri::Runtime>(
    main_window: &Window<R>,
    keep_label: Option<&str>,
) {
    for wv in main_window.webviews() {
        let label = wv.label();
        if label.starts_with("workspace-") && keep_label != Some(label) {
            let _ = wv.hide();
        }
    }
}

fn generate_webview_session_id() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("CSPRNG failure: {e}"))?;
    let mut hex = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn webview_profile_bytes_from_session(session_id: Option<&str>, fallback_seed: &str) -> [u8; 16] {
    if let Some(hex) = session_id
        && hex.len() == 32
        && hex.bytes().all(|b| b.is_ascii_hexdigit())
    {
        let mut out = [0u8; 16];
        for (i, slot) in out.iter_mut().enumerate() {
            if let Ok(byte) = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16) {
                *slot = byte;
            }
        }
        if out != [0u8; 16] {
            return out;
        }
    }
    let mut out = [0u8; 16];
    for (i, b) in fallback_seed.bytes().enumerate() {
        out[i % 16] = out[i % 16].wrapping_mul(31).wrapping_add(b).wrapping_add(1);
    }
    if out == [0u8; 16] {
        out[0] = 1;
    }
    out
}

fn clear_webview_tracking_maps(state: &AppState, label: &str) {
    if let Ok(mut policies) = state.workspace_policies.lock() {
        policies.remove(label);
    }
    if let Ok(mut sessions) = state.active_webview_sessions.lock() {
        sessions.remove(label);
    }
    if let Ok(mut verifiers) = state.active_handoff_verifiers.lock() {
        verifiers.remove(label);
    }
}

fn close_workspace_child_webview<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    label: &str,
    clear_browsing_data: bool,
) {
    clear_webview_tracking_maps(state, label);
    if state.shutting_down.load(Ordering::SeqCst) {
        return;
    }
    if let Some(wv) = app.get_webview(label) {
        if clear_browsing_data {
            let _ = wv.clear_all_browsing_data();
        }
        let _ = wv.close();
    }
}

fn default_main_window_inline_bounds<R: tauri::Runtime>(
    main_window: &Window<R>,
) -> InlineWebviewBounds {
    let scale = main_window
        .scale_factor()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0);
    let (logical_w, logical_h) = main_window
        .inner_size()
        .ok()
        .map(|sz| (f64::from(sz.width) / scale, f64::from(sz.height) / scale))
        .filter(|(w, h)| w.is_finite() && h.is_finite() && *w >= 64.0 && *h >= 64.0)
        .unwrap_or((1220.0, 820.0));
    InlineWebviewBounds {
        x: 48.0,
        y: 0.0,
        width: (logical_w - 48.0).max(1.0),
        height: logical_h.max(1.0),
    }
}

fn attach_new_window_handler<R: tauri::Runtime>(
    builder: WebviewBuilder<R>,
    app: &AppHandle<R>,
    label: &str,
    paired_origin: Url,
) -> WebviewBuilder<R> {
    let new_win_app = app.clone();
    let new_win_label = label.to_string();
    builder.on_new_window(move |url, _features| {
        if is_allowed_remote_navigation(&paired_origin, &url) {
            if let Some(wv) = new_win_app.get_webview(&new_win_label) {
                let _ = wv.navigate(url);
            }
        } else if validate_external_https_url(url.as_str()).is_ok() {
            let _ = open_url_in_os_browser(url.as_str());
        }
        NewWindowResponse::Deny
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StartThreadDraftEvent {
    workspace_id: String,
    prompt: String,
    title: Option<String>,
}

#[allow(clippy::too_many_arguments)]
fn build_workspace_child_webview<R: tauri::Runtime>(
    app: &AppHandle<R>,
    label: &str,
    workspace_id: &str,
    target_url: Url,
    paired_origin: Url,
    console_origin: Option<Url>,
    oidc_origin: Option<Url>,
    profile_id: [u8; 16],
    isolated_data_dir: Option<PathBuf>,
    policies: &Mutex<HashMap<String, Arc<Mutex<WorkspaceNavigationPolicy>>>>,
    active_handoff_verifiers: &Arc<Mutex<HashMap<String, SecretString>>>,
) -> WebviewBuilder<R> {
    let policy = Arc::new(Mutex::new(WorkspaceNavigationPolicy::new(
        paired_origin.clone(),
        console_origin,
        oidc_origin,
        None,
        false,
    )));
    if let Ok(mut map) = policies.lock() {
        map.insert(label.to_string(), Arc::clone(&policy));
    }
    let nav_policy = Arc::clone(&policy);
    let nav_app = app.clone();
    let nav_label = label.to_string();
    let nav_workspace_id = workspace_id.to_string();
    let nav_origin = paired_origin.clone();
    let load_policy = Arc::clone(&policy);
    let load_origin = paired_origin.clone();
    let load_label = label.to_string();
    let load_verifiers = Arc::clone(active_handoff_verifiers);
    #[allow(unused_mut)]
    let mut builder = WebviewBuilder::new(label, WebviewUrl::External(target_url))
        .profile_identifier(profile_id)
        .initialization_script(DESKTOP_EMBED_INIT_SCRIPT)
        .on_navigation(move |target| {
            if target.scheme() == crate::ipc_policy::DESKTOP_START_THREAD_SCHEME {
                let policy_allows = nav_policy
                    .lock()
                    .map(|p| !p.auth_in_progress && p.oauth_callback_port.is_none())
                    .unwrap_or(false);
                let on_paired_origin = nav_app
                    .get_webview(&nav_label)
                    .and_then(|wv| wv.url().ok())
                    .is_some_and(|current| is_allowed_remote_navigation(&nav_origin, &current));
                if policy_allows
                    && on_paired_origin
                    && let Some(req) = crate::ipc_policy::parse_desktop_start_thread_url(target)
                {
                    let _ = nav_app.emit_to(
                        "main",
                        "desktop://start-thread-draft",
                        StartThreadDraftEvent {
                            workspace_id: nav_workspace_id.clone(),
                            prompt: req.prompt,
                            title: req.title,
                        },
                    );
                }
                return false;
            }
            nav_policy
                .lock()
                .map(|mut p| p.evaluate_navigation(target))
                .unwrap_or(false)
        })
        .on_page_load(move |wv, payload| {
            if payload.event() == PageLoadEvent::Finished {
                if let Ok(mut p) = load_policy.lock() {
                    p.on_top_level_page_load(payload.url());
                }
                if is_allowed_remote_navigation(&load_origin, payload.url()) {
                    if payload.url().path() == "/api/auth/desktop/handoff" {
                        let verifier = load_verifiers
                            .lock()
                            .ok()
                            .and_then(|mut map| map.remove(&load_label));
                        if let Some(secret) = verifier {
                            let raw = secret.expose();
                            if !raw.is_empty()
                                && raw.bytes().all(|b| {
                                    b.is_ascii_alphanumeric()
                                        || matches!(b, b'-' | b'_' | b'.' | b'~')
                                })
                            {
                                let script = format!(
                                    "window.__oeCompleteDesktopHandoff && window.__oeCompleteDesktopHandoff(\"{raw}\");"
                                );
                                let _ = wv.eval(&script);
                            }
                        }
                    } else {
                        if let Ok(mut map) = load_verifiers.lock() {
                            map.remove(&load_label);
                        }
                        let _ = wv.eval(DESKTOP_EMBED_REINFORCE_SCRIPT);
                    }
                }
            }
        });
    // On Windows (for WebView2 runtimes < 101 where profile_identifier is ignored)
    // and Linux (WebKitGTK), also pin a per-pairing isolated data_directory.
    // On macOS, bundle.macOS.minimumSystemVersion = "14.0" enforces WKWebsiteDataStore(forIdentifier:).
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    if let Some(dir) = isolated_data_dir {
        builder = builder.data_directory(dir);
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    let _ = isolated_data_dir;
    attach_new_window_handler(builder, app, label, paired_origin)
}

// The server may commit even if the app quits or loses the upload response.
// Keep only the approved origin and never present this as confirmed success.
fn remember_cloud_upload(state: &AppState, destination: &str) -> Result<(), String> {
    let origin = normalize_paired_origin(destination)?;
    if origin.scheme() != "https" {
        return Err("Cloud requires HTTPS".into());
    }
    let mut cfg = state
        .config
        .lock()
        .map_err(|_| "Desktop config lock poisoned")?;
    cfg.unconfirmed_cloud_import_url = Some(origin.origin().ascii_serialization());
    save_state_config(state, &cfg)
}

fn finish_cloud_pairing(
    state: &AppState,
    cfg: &mut DesktopConfig,
    base_url: &str,
) -> Result<(), String> {
    let matched = cfg
        .pending_cloud_pairing
        .as_ref()
        .is_some_and(|p| p.workspace_url == base_url);
    let previous = if matched {
        cfg.pending_cloud_pairing.take()
    } else {
        None
    };
    let unconfirmed = cfg
        .unconfirmed_cloud_import_url
        .take_if(|url| url == base_url);
    if let Err(err) = save_state_config(state, cfg) {
        if unconfirmed.is_some() {
            cfg.unconfirmed_cloud_import_url = unconfirmed;
        }
        if let Some(pending) = previous {
            cfg.pending_cloud_pairing = Some(pending);
        }
        return Err(err);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn upsert_paired_workspace(
    state: &AppState,
    raw_name: &str,
    raw_base_url: &str,
    raw_token: &str,
    console_origin: Option<String>,
    oidc_origin: Option<String>,
) -> Result<WorkspaceSummary, String> {
    let name = raw_name.trim().to_string();
    if name.is_empty() {
        return Err("Workspace name is required".to_string());
    }
    let token = raw_token.trim().to_string();
    if token.is_empty() {
        return Err("Personal AI token is required".to_string());
    }
    let origin = normalize_paired_origin(raw_base_url)?;
    let base_url = origin.as_str().trim_end_matches('/').to_string();
    let normalized_console = normalize_optional_https_origin_string(console_origin.as_deref());
    let normalized_oidc = normalize_optional_https_origin_string(oidc_origin.as_deref());

    let mut cfg = state
        .config
        .lock()
        .map_err(|_| "Desktop config lock poisoned".to_string())?;

    let id = if let Some(existing) = cfg.workspaces.iter().find(|w| w.base_url == base_url) {
        existing.id.clone()
    } else {
        let base_slug = slugify_workspace_id(&name, &origin);
        let mut candidate = if base_slug.is_empty() {
            "workspace".to_string()
        } else {
            base_slug
        };
        let mut counter = 2usize;
        while cfg.workspaces.iter().any(|w| w.id == candidate) {
            candidate = format!("{candidate}-{counter}");
            counter += 1;
        }
        candidate
    };
    validate_paired_workspace_id(&id)?;

    set_paired_workspace_token(state.token_store.as_ref(), &id, &token)?;
    // Rotate the per-pairing WebView profile identifier on every pairing/re-pairing so a
    // new account can never inherit cookies from a previously paired account at this origin.
    let fresh_session_id = generate_webview_session_id()?;

    if let Some(existing) = cfg.workspaces.iter_mut().find(|w| w.id == id) {
        existing.name = name.clone();
        existing.base_url = base_url.clone();
        existing.session_id = Some(fresh_session_id);
        if let Some(console) = normalized_console {
            existing.console_origin = Some(console);
        }
        if let Some(oidc) = normalized_oidc {
            existing.oidc_origin = Some(oidc);
        }
    } else {
        cfg.workspaces.push(PairedWorkspaceRecord {
            id: id.clone(),
            name: name.clone(),
            base_url: base_url.clone(),
            console_origin: normalized_console,
            oidc_origin: normalized_oidc,
            session_id: Some(fresh_session_id),
        });
    }
    finish_cloud_pairing(state, &mut cfg, &base_url)?;

    if let Ok(mut pending) = state.pending_handoffs.lock() {
        pending.remove(&id);
    }

    let sync = state
        .sync_states
        .lock()
        .ok()
        .and_then(|map| map.get(&id).cloned());

    Ok(WorkspaceSummary {
        id,
        name,
        base_url,
        has_token: true,
        connected: sync.as_ref().is_some_and(|s| s.connected),
        last_sync_at: sync.as_ref().and_then(|s| s.last_sync_at.clone()),
        last_error: sync.and_then(|s| s.last_error),
    })
}

#[allow(clippy::too_many_arguments)]
fn emit_oauth_pairing_state<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    status: &str,
    flow_id: &str,
    base_url: &str,
    authorize_url: Option<String>,
    workspace: Option<WorkspaceSummary>,
    error: Option<String>,
) {
    if state.shutting_down.load(Ordering::SeqCst) {
        return;
    }
    let payload = OAuthPairingStateEvent {
        status: status.to_string(),
        flow_id: flow_id.to_string(),
        base_url: base_url.to_string(),
        authorize_url,
        workspace,
        error,
    };
    let _ = app.emit_to("main", "desktop://oauth-pairing-state", payload);
}

fn is_oauth_flow_active(state: &AppState, flow_id: &str) -> bool {
    state
        .oauth_flow
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|f| f.flow_id == flow_id))
        .unwrap_or(false)
}

fn clear_oauth_flow_if_matches(state: &AppState, flow_id: &str) -> Option<ActiveOAuthFlow> {
    let mut guard = state.oauth_flow.lock().ok()?;
    if guard.as_ref().is_some_and(|f| f.flow_id == flow_id) {
        guard.take()
    } else {
        None
    }
}

fn cancel_active_oauth_flow<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    target_flow_id: Option<&str>,
    emit_event: bool,
) -> bool {
    let taken = {
        let Ok(mut guard) = state.oauth_flow.lock() else {
            return false;
        };
        let matches = match (guard.as_ref(), target_flow_id) {
            (Some(active), Some(target)) => active.flow_id == target,
            (Some(_), None) => true,
            (None, _) => false,
        };
        if matches { guard.take() } else { None }
    };

    if let Some(flow) = taken {
        let _ = flow.cancel_tx.send(true);
        if let Some(wv) = app.get_webview(&flow.webview_label) {
            let _ = wv.close();
        }
        if emit_event {
            emit_oauth_pairing_state(
                app,
                state,
                "cancelled",
                &flow.flow_id,
                &flow.base_url,
                None,
                None,
                None,
            );
        }
        true
    } else {
        if target_flow_id.is_none()
            && let Some(main_window) = app.get_window("main")
        {
            for wv in main_window.webviews() {
                if wv.label().starts_with(OAUTH_WEBVIEW_LABEL_PREFIX) {
                    let _ = wv.close();
                }
            }
        }
        false
    }
}

fn take_valid_pending_handoff(
    state: &AppState,
    workspace_id: &str,
    paired_origin: &Url,
    target_url: &Url,
) -> Option<(Url, SecretString)> {
    let pending = state
        .pending_handoffs
        .lock()
        .ok()
        .and_then(|mut map| map.remove(workspace_id))?;
    if pending.created_at.elapsed() >= PENDING_HANDOFF_MAX_AGE {
        return None;
    }
    let handoff_url = build_desktop_handoff_url(
        paired_origin,
        &pending.exchange_url,
        pending.handoff_token.expose(),
        target_url,
    )
    .ok()?;
    Some((handoff_url, pending.verifier))
}

fn current_workspace_session_id(state: &AppState, workspace_id: &str) -> Option<String> {
    if workspace_id == "local" {
        state
            .local_runtime
            .lock()
            .ok()
            .and_then(|rt| rt.session_id.clone())
    } else {
        state.config.lock().ok().and_then(|cfg| {
            cfg.workspaces
                .iter()
                .find(|w| w.id == workspace_id)
                .and_then(|w| w.session_id.clone())
        })
    }
}

fn set_inline_workspace_view_inner<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    input: SetInlineWorkspaceViewInput,
) -> Result<(), String> {
    if state.shutting_down.load(Ordering::SeqCst) {
        return Ok(());
    }

    let has_active_oauth = state
        .oauth_flow
        .lock()
        .ok()
        .is_some_and(|guard| guard.is_some());

    if has_active_oauth {
        if let Some(ref bounds) = input.bounds {
            validate_inline_bounds(bounds)?;
        }
        let main_window = app
            .get_window("main")
            .ok_or_else(|| "Main cockpit window is not available".to_string())?;
        // System-browser OAuth keeps all child WebViews hidden so the main UI
        // browser-sign-in card ("Open in browser" + "Copy sign-in link") stays visible.
        hide_workspace_child_webviews(&main_window, None);
        return Ok(());
    }

    if !input.visible {
        let main_window = app
            .get_window("main")
            .ok_or_else(|| "Main cockpit window is not available".to_string())?;
        hide_workspace_child_webviews(&main_window, None);
        return Ok(());
    }

    let bounds = input.bounds.as_ref().ok_or_else(|| {
        "Inline WebView bounds are required when showing workspace view".to_string()
    })?;
    validate_inline_bounds(bounds)?;

    let workspace_id = input
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "workspaceId is required when showing inline workspace view".to_string())?;

    let (label, paired_origin, console_origin, oidc_origin, session_id) = if workspace_id == "local"
    {
        let (origin_str, local_session_id) = {
            let mut rt = state
                .local_runtime
                .lock()
                .map_err(|_| "Local runtime state lock poisoned".to_string())?;
            let origin = rt.local_origin.clone().ok_or_else(|| {
                "Local workspace is not running; start Local Mode first".to_string()
            })?;
            if rt.session_id.is_none() {
                rt.session_id = generate_webview_session_id().ok();
            }
            (origin, rt.session_id.clone())
        };
        let origin = normalize_local_origin(&origin_str)?;
        (
            LOCAL_WORKSPACE_WINDOW_LABEL.to_string(),
            origin,
            None,
            None,
            local_session_id,
        )
    } else {
        validate_paired_workspace_id(workspace_id)?;
        let ws = {
            let mut cfg = state
                .config
                .lock()
                .map_err(|_| "Desktop config lock poisoned".to_string())?;
            let (ws_cloned, needs_save) = {
                let ws = cfg
                    .workspaces
                    .iter_mut()
                    .find(|w| w.id == workspace_id)
                    .ok_or_else(|| format!("Unknown paired workspace: {workspace_id}"))?;
                let mut mutated = false;
                if ws.session_id.is_none()
                    && let Ok(fresh) = generate_webview_session_id()
                {
                    ws.session_id = Some(fresh);
                    mutated = true;
                }
                (ws.clone(), mutated)
            };
            if needs_save {
                let _ = save_state_config(state, &cfg);
            }
            ws_cloned
        };
        let origin = normalize_paired_origin(&ws.base_url)?;
        let console_origin = normalize_optional_https_origin(ws.console_origin.as_deref());
        let oidc_origin = normalize_optional_https_origin(ws.oidc_origin.as_deref());
        (
            workspace_window_label(&ws.id),
            origin,
            console_origin,
            oidc_origin,
            ws.session_id,
        )
    };

    let target_url = build_workspace_target_url(&paired_origin, input.route.as_ref())?;
    let pending_handoff =
        take_valid_pending_handoff(state, workspace_id, &paired_origin, &target_url);
    let has_handoff = pending_handoff.is_some();
    let initial_or_nav_url = match pending_handoff {
        Some((handoff_url, verifier)) => {
            if let Ok(mut verifiers) = state.active_handoff_verifiers.lock() {
                verifiers.insert(label.clone(), verifier);
            }
            handoff_url
        }
        None => target_url.clone(),
    };
    let rect = logical_rect_from_bounds(bounds);

    let main_window = app
        .get_window("main")
        .ok_or_else(|| "Main cockpit window is not available".to_string())?;
    hide_workspace_child_webviews(&main_window, Some(&label));

    if let Some(existing) = app.get_webview(&label) {
        let existing_session_matches = state
            .active_webview_sessions
            .lock()
            .ok()
            .and_then(|map| map.get(&label).cloned())
            .as_deref()
            == session_id.as_deref();
        if existing_session_matches {
            let policy_lock_opt = state
                .workspace_policies
                .lock()
                .ok()
                .and_then(|policies| policies.get(&label).cloned());
            if let Some(policy_lock) = policy_lock_opt
                && let Ok(mut policy) = policy_lock.lock()
                && policy.paired_origin.scheme() == "https"
            {
                policy.console_origin = console_origin
                    .or_else(|| Url::parse(crate::ipc_policy::DEFAULT_CONSOLE_ORIGIN).ok());
                policy.oidc_origin = oidc_origin;
            }
            let _ = existing.set_bounds(rect);
            if has_handoff || input.route.is_some() {
                let _ = existing.navigate(initial_or_nav_url);
            }
            let _ = existing.show();
            return Ok(());
        }
        // Existing child WebView belongs to a rotated/stale pairing session; tear it down
        // before attaching a fresh isolated profile below.
        close_workspace_child_webview(app, state, &label, true);
    }

    if state.shutting_down.load(Ordering::SeqCst) {
        clear_webview_tracking_maps(state, &label);
        return Ok(());
    }

    let profile_id = webview_profile_bytes_from_session(session_id.as_deref(), &label);
    let isolated_data_dir = session_id.as_deref().and_then(|sid| {
        state
            .config_path
            .parent()
            .map(|p| p.join("webview-sessions").join(sid))
    });
    let builder = build_workspace_child_webview(
        app,
        &label,
        workspace_id,
        initial_or_nav_url,
        paired_origin,
        console_origin,
        oidc_origin,
        profile_id,
        isolated_data_dir,
        &state.workspace_policies,
        &state.active_handoff_verifiers,
    );
    if let Err(e) = main_window.add_child(
        builder,
        LogicalPosition::new(bounds.x, bounds.y),
        LogicalSize::new(bounds.width, bounds.height),
    ) {
        clear_webview_tracking_maps(state, &label);
        return Err(format!("Failed to attach inline workspace WebView: {e}"));
    }

    // Re-check shutdown and session rotation after add_child (which ran without locks)
    // so concurrent re-pairing/unpairing/shutdown never leaves a stale WebView attached.
    if state.shutting_down.load(Ordering::SeqCst) {
        clear_webview_tracking_maps(state, &label);
        return Ok(());
    }
    if current_workspace_session_id(state, workspace_id) != session_id {
        close_workspace_child_webview(app, state, &label, true);
        return Ok(());
    }
    if let Some(sid) = session_id
        && let Ok(mut sessions) = state.active_webview_sessions.lock()
    {
        sessions.insert(label, sid);
    }

    Ok(())
}

#[tauri::command]
fn desktop_list_workspaces<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<WorkspaceSummary>, String> {
    assert_main_cockpit_caller(&webview)?;
    let cfg = state
        .config
        .lock()
        .map_err(|_| "Desktop config lock poisoned".to_string())?;
    let sync = state
        .sync_states
        .lock()
        .map_err(|_| "Sync state lock poisoned".to_string())?;
    Ok(build_workspace_summaries(
        &cfg,
        &sync,
        state.token_store.as_ref(),
    ))
}

#[tauri::command]
async fn desktop_pair_workspace<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    input: PairWorkspaceInput,
) -> Result<WorkspaceSummary, String> {
    assert_main_cockpit_caller(&webview)?;
    let summary = upsert_paired_workspace(
        &state,
        &input.name,
        &input.base_url,
        &input.token,
        None,
        None,
    )?;
    // Re-pairing a workspace rotates its isolated WebView profile_identifier and clears
    // any open child WebView's browsing data.
    close_workspace_child_webview(&app, &state, &workspace_window_label(&summary.id), true);
    sync_sidecar(&state).await?;
    Ok(summary)
}

#[tauri::command]
async fn desktop_unpair_workspace<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    workspace_id: String,
) -> Result<(), String> {
    assert_main_cockpit_caller(&webview)?;
    validate_paired_workspace_id(&workspace_id)?;
    delete_paired_workspace_token(state.token_store.as_ref(), &workspace_id)?;
    {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        cfg.workspaces.retain(|w| w.id != workspace_id);
        save_state_config(&state, &cfg)?;
    }
    if let Ok(mut sync) = state.sync_states.lock() {
        sync.remove(&workspace_id);
    }
    if let Ok(mut pending) = state.pending_handoffs.lock() {
        pending.remove(&workspace_id);
    }

    let window_label = workspace_window_label(&workspace_id);
    close_workspace_child_webview(&app, &state, &window_label, true);

    sync_sidecar(&state).await?;
    Ok(())
}

#[tauri::command]
async fn desktop_open_workspace_window<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    workspace_id: String,
    route: Option<WorkspaceRouteTarget>,
) -> Result<(), String> {
    assert_main_cockpit_caller(&webview)?;
    validate_paired_workspace_id(&workspace_id)?;
    let main_window = app
        .get_window("main")
        .ok_or_else(|| "Main cockpit window is not available".to_string())?;
    let bounds = default_main_window_inline_bounds(&main_window);
    set_inline_workspace_view_inner(
        &app,
        &state,
        SetInlineWorkspaceViewInput {
            visible: true,
            workspace_id: Some(workspace_id),
            route,
            bounds: Some(bounds),
        },
    )?;
    let _ = main_window.unminimize();
    let _ = main_window.show();
    Ok(())
}

#[tauri::command]
async fn desktop_set_inline_workspace_view<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    input: SetInlineWorkspaceViewInput,
) -> Result<(), String> {
    assert_main_cockpit_caller(&webview)?;
    set_inline_workspace_view_inner(&app, &state, input)
}

fn reload_inline_workspace_view_inner<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    raw_workspace_id: &str,
) -> Result<(), String> {
    if state.shutting_down.load(Ordering::SeqCst) {
        return Ok(());
    }
    let workspace_id = raw_workspace_id.trim();
    if workspace_id.is_empty() {
        return Err("workspaceId is required".to_string());
    }
    let has_active_oauth = state
        .oauth_flow
        .lock()
        .ok()
        .is_some_and(|guard| guard.is_some());
    if has_active_oauth {
        return Ok(());
    }
    let has_pending_handoff = state
        .pending_handoffs
        .lock()
        .ok()
        .is_some_and(|map| map.contains_key(workspace_id));
    if has_pending_handoff {
        return Ok(());
    }

    let (label, paired_origin, expected_session_id) = if workspace_id == "local" {
        let (origin_opt, local_session_id) = {
            let rt = state
                .local_runtime
                .lock()
                .map_err(|_| "Local runtime state lock poisoned".to_string())?;
            (rt.local_origin.clone(), rt.session_id.clone())
        };
        let Some(origin_str) = origin_opt else {
            return Ok(());
        };
        let origin = normalize_local_origin(&origin_str)?;
        (
            LOCAL_WORKSPACE_WINDOW_LABEL.to_string(),
            origin,
            local_session_id,
        )
    } else {
        validate_paired_workspace_id(workspace_id)?;
        let ws = {
            let cfg = state
                .config
                .lock()
                .map_err(|_| "Desktop config lock poisoned".to_string())?;
            cfg.workspaces
                .iter()
                .find(|w| w.id == workspace_id)
                .cloned()
        };
        let Some(ws) = ws else {
            return Ok(());
        };
        let origin = normalize_paired_origin(&ws.base_url)?;
        (workspace_window_label(&ws.id), origin, ws.session_id)
    };

    let has_active_handoff_exchange = state
        .active_handoff_verifiers
        .lock()
        .ok()
        .is_some_and(|map| map.contains_key(&label));
    if has_active_handoff_exchange {
        return Ok(());
    }

    let existing_session_matches = state
        .active_webview_sessions
        .lock()
        .ok()
        .and_then(|map| map.get(&label).cloned())
        .as_deref()
        == expected_session_id.as_deref();
    if !existing_session_matches {
        close_workspace_child_webview(app, state, &label, true);
        return Ok(());
    }

    let Some(existing) = app.get_webview(&label) else {
        return Ok(());
    };

    // Only reload when the WebView is resting on a regular paired-origin page.
    // Never interrupt an active desktop handoff trampoline, permitted external SSO
    // navigation, or a WebView whose current URL cannot be inspected.
    let Ok(current_url) = existing.url() else {
        return Ok(());
    };
    if is_allowed_remote_navigation(&paired_origin, &current_url)
        && current_url.path() != "/api/auth/desktop/handoff"
    {
        let _ = existing.reload();
    }
    Ok(())
}

#[tauri::command]
async fn desktop_reload_inline_workspace_view<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    workspace_id: String,
) -> Result<(), String> {
    assert_main_cockpit_caller(&webview)?;
    reload_inline_workspace_view_inner(&app, &state, &workspace_id)
}

#[tauri::command]
async fn desktop_start_oauth_pairing<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    input: StartOAuthPairingInput,
) -> Result<OAuthPairingStartResult, String> {
    assert_main_cockpit_caller(&webview)?;
    if let Some(ref bounds) = input.bounds {
        validate_inline_bounds(bounds)?;
    }
    let origin = normalize_paired_origin(&input.base_url)?;
    let base_url = origin.as_str().trim_end_matches('/').to_string();

    cancel_active_oauth_flow(&app, &state, None, false);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind OAuth loopback listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to inspect OAuth loopback port: {e}"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/oauth/callback");

    let flow_id = generate_flow_id()?;
    let pkce = generate_pkce_pair()?;
    let webview_label = oauth_webview_label(&flow_id);
    let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);

    {
        let mut guard = state
            .oauth_flow
            .lock()
            .map_err(|_| "OAuth flow state lock poisoned".to_string())?;
        *guard = Some(ActiveOAuthFlow {
            flow_id: flow_id.clone(),
            webview_label: webview_label.clone(),
            base_url: base_url.clone(),
            authorize_url: None,
            cancel_tx,
        });
    }

    if let Some(main_window) = app.get_window("main") {
        hide_workspace_child_webviews(&main_window, None);
    }

    let prepare_fut = state.sidecar.send_command_with_timeout(
        "oauth_prepare_pairing",
        serde_json::json!({
            "baseUrl": base_url,
            "redirectUri": redirect_uri,
            "codeVerifier": pkce.code_verifier.expose(),
        }),
        Duration::from_secs(30),
    );

    let prepare_res = tokio::select! {
        biased;
        _ = cancel_rx.changed() => {
            clear_oauth_flow_if_matches(&state, &flow_id);
            return Err("Sign-in cancelled".to_string());
        }
        res = prepare_fut => res,
    };

    if *cancel_rx.borrow() || !is_oauth_flow_active(&state, &flow_id) {
        clear_oauth_flow_if_matches(&state, &flow_id);
        return Err("Sign-in cancelled".to_string());
    }

    let prepare_val = match prepare_res {
        Ok(val) => val,
        Err(err) => {
            clear_oauth_flow_if_matches(&state, &flow_id);
            emit_oauth_pairing_state(
                &app,
                &state,
                "error",
                &flow_id,
                &base_url,
                None,
                None,
                Some(err.clone()),
            );
            return Err(err);
        }
    };

    let client_id = prepare_val
        .get("clientId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            clear_oauth_flow_if_matches(&state, &flow_id);
            "Sidecar oauth_prepare_pairing did not return clientId".to_string()
        })?
        .to_string();
    let code_challenge = prepare_val
        .get("codeChallenge")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            clear_oauth_flow_if_matches(&state, &flow_id);
            "Sidecar oauth_prepare_pairing did not return codeChallenge".to_string()
        })?
        .to_string();
    let console_origin_str = normalize_optional_https_origin_string(
        prepare_val.get("consoleOrigin").and_then(|v| v.as_str()),
    );
    let oidc_origin_str = normalize_optional_https_origin_string(
        prepare_val.get("oidcOrigin").and_then(|v| v.as_str()),
    );
    let suggested_name = prepare_val
        .get("suggestedName")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let supports_desktop_session = prepare_val
        .get("supportsDesktopSession")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let display_name = input
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or(suggested_name)
        .unwrap_or_else(|| origin.host_str().unwrap_or("Workspace").to_string());

    let authorize_url = build_oauth_authorize_url(
        &origin,
        &client_id,
        &redirect_uri,
        &code_challenge,
        &pkce.state,
        supports_desktop_session,
    )?;
    let authorize_url_str = authorize_url.as_str().to_string();

    if let Ok(mut guard) = state.oauth_flow.lock()
        && let Some(active) = guard.as_mut()
        && active.flow_id == flow_id
    {
        active.authorize_url = Some(authorize_url_str.clone());
    }

    // Open sign-in in the user's system default browser (where existing cloud /
    // SSO / passkey sessions live). Failure to launch is non-fatal because the
    // Desktop UI also presents "Open in browser" and "Copy sign-in link".
    #[cfg(not(test))]
    let _ = open_url_in_os_browser(&authorize_url_str);

    let bg_app = app.clone();
    let bg_state = Arc::clone(&state);
    let bg_flow_id = flow_id.clone();
    let bg_base_url = base_url.clone();
    let bg_label = webview_label.clone();
    let bg_authorize_url = authorize_url_str.clone();

    tauri::async_runtime::spawn(async move {
        let outcome =
            await_oauth_callback(listener, &pkce.state, &mut cancel_rx, OAUTH_FLOW_TIMEOUT).await;

        match outcome {
            OAuthCallbackOutcome::FlowCancelled => {}
            OAuthCallbackOutcome::Timeout => {
                if clear_oauth_flow_if_matches(&bg_state, &bg_flow_id).is_some()
                    && !bg_state.shutting_down.load(Ordering::SeqCst)
                {
                    close_workspace_child_webview(&bg_app, &bg_state, &bg_label, false);
                    emit_oauth_pairing_state(
                        &bg_app,
                        &bg_state,
                        "error",
                        &bg_flow_id,
                        &bg_base_url,
                        None,
                        None,
                        Some("Sign-in timed out after 5 minutes".to_string()),
                    );
                }
            }
            OAuthCallbackOutcome::Cancelled => {
                if clear_oauth_flow_if_matches(&bg_state, &bg_flow_id).is_some()
                    && !bg_state.shutting_down.load(Ordering::SeqCst)
                {
                    close_workspace_child_webview(&bg_app, &bg_state, &bg_label, false);
                    emit_oauth_pairing_state(
                        &bg_app,
                        &bg_state,
                        "cancelled",
                        &bg_flow_id,
                        &bg_base_url,
                        None,
                        None,
                        None,
                    );
                }
            }
            OAuthCallbackOutcome::Error(err) => {
                if clear_oauth_flow_if_matches(&bg_state, &bg_flow_id).is_some()
                    && !bg_state.shutting_down.load(Ordering::SeqCst)
                {
                    close_workspace_child_webview(&bg_app, &bg_state, &bg_label, false);
                    emit_oauth_pairing_state(
                        &bg_app,
                        &bg_state,
                        "error",
                        &bg_flow_id,
                        &bg_base_url,
                        None,
                        None,
                        Some(err),
                    );
                }
            }
            OAuthCallbackOutcome::Code(code) => {
                if bg_state.shutting_down.load(Ordering::SeqCst)
                    || !is_oauth_flow_active(&bg_state, &bg_flow_id)
                {
                    return;
                }
                emit_oauth_pairing_state(
                    &bg_app,
                    &bg_state,
                    "exchanging",
                    &bg_flow_id,
                    &bg_base_url,
                    Some(bg_authorize_url.clone()),
                    None,
                    None,
                );

                let exchange_req = OAuthExchangeRequest {
                    base_url: bg_base_url.clone(),
                    client_id: client_id.clone(),
                    code,
                    redirect_uri: redirect_uri.clone(),
                    code_verifier: pkce.code_verifier.clone(),
                    webview_verifier: supports_desktop_session
                        .then(|| pkce.webview_verifier.clone()),
                };
                let exchange_fut = bg_state.sidecar.send_command_with_timeout(
                    "oauth_exchange_code",
                    exchange_req.to_sidecar_params(),
                    Duration::from_secs(30),
                );
                let exchange_res = tokio::select! {
                    biased;
                    _ = cancel_rx.changed() => return,
                    res = exchange_fut => res,
                };
                if *cancel_rx.borrow()
                    || bg_state.shutting_down.load(Ordering::SeqCst)
                    || !is_oauth_flow_active(&bg_state, &bg_flow_id)
                {
                    return;
                }

                let exchange_val = match exchange_res {
                    Ok(val) => val,
                    Err(err) => {
                        if clear_oauth_flow_if_matches(&bg_state, &bg_flow_id).is_some()
                            && !bg_state.shutting_down.load(Ordering::SeqCst)
                        {
                            close_workspace_child_webview(&bg_app, &bg_state, &bg_label, false);
                            emit_oauth_pairing_state(
                                &bg_app,
                                &bg_state,
                                "error",
                                &bg_flow_id,
                                &bg_base_url,
                                None,
                                None,
                                Some(err),
                            );
                        }
                        return;
                    }
                };

                let access_token = exchange_val
                    .get("accessToken")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.starts_with("oe_user_"));
                let Some(token_str) = access_token else {
                    if clear_oauth_flow_if_matches(&bg_state, &bg_flow_id).is_some()
                        && !bg_state.shutting_down.load(Ordering::SeqCst)
                    {
                        close_workspace_child_webview(&bg_app, &bg_state, &bg_label, false);
                        emit_oauth_pairing_state(
                            &bg_app,
                            &bg_state,
                            "error",
                            &bg_flow_id,
                            &bg_base_url,
                            None,
                            None,
                            Some("OAuth token exchange did not return an oe_user_ token".to_string()),
                        );
                    }
                    return;
                };

                // Atomic commit point: claim the active OAuth flow before mutating persisted
                // workspace credentials or staging any handoff token, so a concurrent
                // cancellation can never leave an orphaned committed pairing behind.
                if *cancel_rx.borrow()
                    || bg_state.shutting_down.load(Ordering::SeqCst)
                    || clear_oauth_flow_if_matches(&bg_state, &bg_flow_id).is_none()
                {
                    return;
                }

                let persist_res = {
                    let res = upsert_paired_workspace(
                        &bg_state,
                        &display_name,
                        &bg_base_url,
                        token_str,
                        console_origin_str,
                        oidc_origin_str,
                    );
                    if let Ok(ref summary) = res
                        && supports_desktop_session
                        && let (Some(handoff_token), Some(exchange_url)) = (
                            exchange_val
                                .get("desktopHandoffToken")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty()),
                            exchange_val
                                .get("desktopHandoffExchangeUrl")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty()),
                        )
                        && let Ok(mut pending) = bg_state.pending_handoffs.lock()
                    {
                        pending.insert(
                            summary.id.clone(),
                            PendingDesktopHandoff {
                                exchange_url: exchange_url.to_string(),
                                handoff_token: SecretString::new(handoff_token.to_string()),
                                verifier: pkce.webview_verifier.clone(),
                                created_at: Instant::now(),
                            },
                        );
                    }
                    res
                };
                match persist_res {
                    Ok(summary) => {
                        if bg_state.shutting_down.load(Ordering::SeqCst) {
                            return;
                        }
                        close_workspace_child_webview(
                            &bg_app,
                            &bg_state,
                            &workspace_window_label(&summary.id),
                            true,
                        );
                        let _ = sync_sidecar(&bg_state).await;
                        if bg_state.shutting_down.load(Ordering::SeqCst) {
                            return;
                        }
                        close_workspace_child_webview(&bg_app, &bg_state, &bg_label, false);
                        restore_main_window(&bg_app);
                        emit_oauth_pairing_state(
                            &bg_app,
                            &bg_state,
                            "completed",
                            &bg_flow_id,
                            &bg_base_url,
                            None,
                            Some(summary),
                            None,
                        );
                    }
                    Err(err) => {
                        if bg_state.shutting_down.load(Ordering::SeqCst) {
                            return;
                        }
                        close_workspace_child_webview(&bg_app, &bg_state, &bg_label, false);
                        emit_oauth_pairing_state(
                            &bg_app,
                            &bg_state,
                            "error",
                            &bg_flow_id,
                            &bg_base_url,
                            None,
                            None,
                            Some(err),
                        );
                    }
                }
            }
        }
    });

    emit_oauth_pairing_state(
        &app,
        &state,
        "awaiting_user",
        &flow_id,
        &base_url,
        Some(authorize_url_str.clone()),
        None,
        None,
    );

    Ok(OAuthPairingStartResult {
        flow_id,
        base_url,
        authorize_url: Some(authorize_url_str),
    })
}

#[tauri::command]
fn desktop_cancel_oauth_pairing<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    flow_id: Option<String>,
) -> Result<bool, String> {
    assert_main_cockpit_caller(&webview)?;
    Ok(cancel_active_oauth_flow(&app, &state, flow_id.as_deref(), true))
}

#[tauri::command]
fn desktop_get_local_mode_status<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
) -> Result<LocalModeStatus, String> {
    assert_main_cockpit_caller(&webview)?;
    Ok(build_local_mode_status(&state))
}

async fn start_local_mode_inner(
    state: &AppState,
    preferred_port: Option<u16>,
) -> Result<LocalModeStatus, String> {
    let _local_guard = state.local_mode_lock.lock().await;
    if state.shutting_down.load(Ordering::SeqCst) {
        return Err("Desktop application is shutting down".to_string());
    }
    ensure_config_writable(state)?;
    if !state.token_store.is_available() {
        return Err(state.token_store.availability_error().unwrap_or_else(|| {
            "Secret storage is currently unavailable; resolve recovery before starting Local Mode."
                .to_string()
        }));
    }

    let env_db_override = local_database_url_override();

    // Resolve cluster state & secrets before minting or starting PG17.
    let (secrets, cluster_initialized) = if env_db_override.is_some() {
        (ensure_local_secrets(state.token_store.as_ref())?, false)
    } else {
        let cluster_state = state.pg_supervisor.inspect_cluster_state()?;
        let resolved = resolve_or_initialize_local_secrets(
            state.pg_supervisor.data_dir(),
            state.token_store.as_ref(),
        )?;
        (resolved, cluster_state.is_initialized())
    };

    // Ensure local_installation_id is resolved without silently minting a new ID for
    // an already-initialized cluster (ADR 0099). When the cluster is Absent (e.g. a
    // cloud-only user starting Local Mode for the first time), mint it now so the
    // sidecar never falls back to the placeholder "local" ID.
    let local_credentials = {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        if !cfg
            .local_installation_id
            .as_deref()
            .is_some_and(is_valid_installation_id)
        {
            if let Some(vault_id) = get_local_installation_id(state.token_store.as_ref())?
                .filter(|id| is_valid_installation_id(id))
            {
                cfg.local_installation_id = Some(vault_id);
                save_state_config(state, &cfg)?;
            } else if cluster_initialized {
                return Err(format!(
                    "An existing Local Mode database was found at '{}', but its local installation ID is missing from {}. Import your existing macOS Keychain secrets or reset secret storage recovery before starting Local Mode.",
                    state.pg_supervisor.data_dir().display(),
                    state.token_store.backend_kind().display_label()
                ));
            } else {
                cfg.local_installation_id = Some(generate_installation_id()?);
                save_state_config(state, &cfg)?;
            }
        }
        collect_local_credentials_payload(&cfg, state.token_store.as_ref())?
            .ok_or_else(|| "Failed to resolve local installation ID for Local Mode".to_string())?
    };

    let (database_url, started_pg_here) = if let Some(override_url) = env_db_override {
        let secret_url = SecretString::new(override_url);
        if let Ok(mut rt) = state.local_runtime.lock() {
            rt.external_database_url = Some(secret_url.clone());
        }
        (secret_url, false)
    } else {
        let was_running = state.pg_supervisor.snapshot().running;
        let started = state.pg_supervisor.start_pg17(state.token_store.as_ref())?;
        (started.database_url, !was_running)
    };

    if state.shutting_down.load(Ordering::SeqCst) {
        if started_pg_here {
            let _ = state
                .pg_supervisor
                .stop_pg17_bounded(Duration::from_secs(3))
                .await;
        }
        return Err("Desktop application is shutting down".to_string());
    }

    let existing_cfg = load_local_config(state.pg_supervisor.data_dir());
    let effective_preferred_port = preferred_port.or(existing_cfg.preferred_web_port);

    let sidecar_res = state
        .sidecar
        .send_command_with_timeout(
            "start_local_workspace",
            serde_json::json!({
                "databaseUrl": database_url.expose(),
                "authSecret": secrets.auth_secret.expose(),
                "agentEncryptionKey": secrets.agent_encryption_key.expose(),
                "preferredPort": effective_preferred_port,
                "localCredentials": local_credentials,
            }),
            Duration::from_secs(180),
        )
        .await;

    let mut result = match sidecar_res {
        Ok(val) => val,
        Err(err) => {
            if started_pg_here {
                let _ = state
                    .pg_supervisor
                    .stop_pg17_bounded(Duration::from_secs(3))
                    .await;
            }
            return Err(err);
        }
    };

    if state.shutting_down.load(Ordering::SeqCst) {
        let _ = state
            .sidecar
            .send_command_if_initialized(
                "stop_local_workspace",
                serde_json::json!({}),
                Duration::from_secs(2),
            )
            .await;
        if started_pg_here {
            let _ = state
                .pg_supervisor
                .stop_pg17_bounded(Duration::from_secs(3))
                .await;
        }
        return Err("Desktop application is shutting down".to_string());
    }

    let finalize = (|| -> Result<(), String> {
        persist_bootstrapped_local_credentials(state.token_store.as_ref(), &mut result)?;
        let raw_origin = result
            .get("origin")
            .or_else(|| result.get("url"))
            .or_else(|| result.get("baseUrl"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or_else(|| {
                result
                    .get("port")
                    .and_then(|v| v.as_u64())
                    .map(|p| format!("http://127.0.0.1:{p}"))
            })
            .ok_or_else(|| "Sidecar start_local_workspace did not return local origin".to_string())?;

        let parsed_origin = normalize_local_origin(&raw_origin)?;
        let local_origin = parsed_origin.as_str().trim_end_matches('/').to_string();
        let mcp_url = result
            .get("mcpUrl")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("{local_origin}/api/mcp"));

        let updated_cfg = LocalModeConfig {
            mode: "local".to_string(),
            preferred_web_port: effective_preferred_port.or(parsed_origin.port()),
        };
        save_local_config(state.pg_supervisor.data_dir(), &updated_cfg)?;

        if let Ok(mut rt) = state.local_runtime.lock() {
            rt.node_running = true;
            rt.local_origin = Some(local_origin);
            rt.mcp_url = Some(mcp_url);
            rt.session_id = generate_webview_session_id().ok();
        }
        Ok(())
    })();

    if let Err(err) = finalize {
        let _ = state
            .sidecar
            .send_command_if_initialized(
                "stop_local_workspace",
                serde_json::json!({}),
                Duration::from_secs(15),
            )
            .await;
        if started_pg_here {
            let _ = state
                .pg_supervisor
                .stop_pg17_bounded(Duration::from_secs(5))
                .await;
        }
        return Err(err);
    }

    Ok(build_local_mode_status(state))
}

#[tauri::command]
async fn desktop_start_local_mode<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    preferred_port: Option<u16>,
) -> Result<LocalModeStatus, String> {
    assert_main_cockpit_caller(&webview)?;
    start_local_mode_inner(&state, preferred_port).await
}

#[tauri::command]
async fn desktop_stop_local_mode<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
) -> Result<LocalModeStatus, String> {
    assert_main_cockpit_caller(&webview)?;
    let _local_guard = state.local_mode_lock.lock().await;
    stop_local_mode_inner(Some(&app), &state).await?;
    Ok(build_local_mode_status(&state))
}

#[tauri::command]
async fn desktop_open_local_workspace_window<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    route: Option<WorkspaceRouteTarget>,
) -> Result<(), String> {
    assert_main_cockpit_caller(&webview)?;
    let main_window = app
        .get_window("main")
        .ok_or_else(|| "Main cockpit window is not available".to_string())?;
    let bounds = default_main_window_inline_bounds(&main_window);
    set_inline_workspace_view_inner(
        &app,
        &state,
        SetInlineWorkspaceViewInput {
            visible: true,
            workspace_id: Some("local".to_string()),
            route,
            bounds: Some(bounds),
        },
    )?;
    let _ = main_window.unminimize();
    let _ = main_window.show();
    Ok(())
}

#[tauri::command]
async fn desktop_migrate_local_to_cloud<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    input: cloud_import::MigrationRequest,
) -> Result<MigrateLocalToCloudResult, String> {
    assert_main_cockpit_caller(&webview)?;
    let _local_guard = state.local_mode_lock.lock().await;
    let Some(_migration_flag) = AtomicFlagGuard::acquire(&state.migration_in_flight) else {
        return Err("A Local-to-Cloud workspace migration is already in progress.".to_string());
    };
    ensure_config_writable(&state)?;
    if let Some(pending) = state
        .config
        .lock()
        .map_err(|_| "Desktop config lock poisoned")?
        .pending_cloud_pairing
        .clone()
    {
        // Reopening the dialog can never upload a second time after a committed move.
        return Ok(pending);
    }

    let local_secrets = get_local_secrets(state.token_store.as_ref())?.ok_or_else(|| {
        "Local Mode keys are not initialized; initialize Local Mode before migrating".to_string()
    })?;

    let env_db_override = local_database_url_override();

    let mut started_pg_here = false;
    let (database_url, pg_bin_dir) = if let Some(override_url) = env_db_override {
        let bin_dir = resolve_pg_binaries(
            pg_supervisor::PG_TARGET_MAJOR,
            state.resource_dir.as_deref(),
        )
        .ok()
        .map(|b| b.bin_dir.to_string_lossy().into_owned());
        (SecretString::new(override_url), bin_dir)
    } else if let Some(active_url) = state.pg_supervisor.current_database_url() {
        let bin_dir = state
            .pg_supervisor
            .snapshot()
            .bin_dir
            .map(|p| p.to_string_lossy().into_owned());
        (active_url, bin_dir)
    } else {
        started_pg_here = !state.pg_supervisor.snapshot().running;
        let started = state.pg_supervisor.start_pg17(state.token_store.as_ref())?;
        (
            started.database_url,
            Some(started.bin_dir.to_string_lossy().into_owned()),
        )
    };

    let transfer = async {
        let mut params = match input {
            cloud_import::MigrationRequest::Guided {
                mode: cloud_import::GuidedMode::Browser,
            } => {
                cloud_import::authorize(&app, &state, database_url.expose(), pg_bin_dir.as_deref())
                    .await?
            }
            cloud_import::MigrationRequest::Manual(input) => {
                let origin = normalize_paired_origin(&input.cloud_api_url)?;
                validate_paired_workspace_id(input.workspace_id.trim())?;
                if input.cloud_auth_token.trim().is_empty()
                    || input.owner_email.trim().is_empty()
                    || input.owner_password.is_empty()
                {
                    return Err(
                        "Cloud authorization and owner credentials are required".to_string()
                    );
                }
                serde_json::json!({
                    "cloudApiUrl": origin.as_str().trim_end_matches('/'),
                    "workspaceId": input.workspace_id.trim(),
                    "cloudAuthToken": input.cloud_auth_token.trim(),
                    "ownerEmail": input.owner_email.trim(),
                    "ownerPassword": input.owner_password,
                    "workspaceName": input.workspace_name,
                })
            }
        };
        let workspace_id = params["workspaceId"]
            .as_str()
            .ok_or("Missing workspace ID")?
            .to_owned();
        let requested_name = params["workspaceName"].as_str().map(str::to_string);
        params["databaseUrl"] = serde_json::json!(database_url.expose());
        params["pgBinDir"] = serde_json::json!(pg_bin_dir);
        params["sourceKeys"] = serde_json::json!({
            "agentEncryptionKey": local_secrets.agent_encryption_key.expose(),
            "authSecret": local_secrets.auth_secret.expose(),
        });
        let sidecar_res = state
            .sidecar
            .send_command_with_timeout("migrate_local_to_cloud", params, Duration::from_secs(600))
            .await?;
        Ok::<_, String>((workspace_id, requested_name, sidecar_res))
    }
    .await;
    let (workspace_id, requested_name, sidecar_res) = match transfer {
        Ok(done) => done,
        Err(error) => {
            if started_pg_here {
                let _ = state
                    .pg_supervisor
                    .stop_pg17_bounded(Duration::from_secs(5))
                    .await;
            }
            return Err(error);
        }
    };

    let migrated_ws_id = sidecar_res
        .get("workspaceId")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(workspace_id);
    validate_paired_workspace_id(&migrated_ws_id)?;
    let raw_workspace_url = sidecar_res
        .get("workspaceUrl")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Sidecar migration did not return workspaceUrl".to_string())?;
    let organization_id = sidecar_res
        .get("organizationId")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Sidecar migration did not return organizationId".to_string())?;
    let workspace_name = sidecar_res
        .get("workspaceName")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            requested_name
                .as_ref()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "Cloud Workspace".to_string());

    let ws_origin = normalize_paired_origin(raw_workspace_url)?;
    let workspace_url = ws_origin.as_str().trim_end_matches('/').to_string();

    let mut outcome = MigrateLocalToCloudResult {
        ok: true,
        pairing_required: true,
        workspace_id: migrated_ws_id.clone(),
        workspace_url: workspace_url.clone(),
        organization_id,
    };

    // Persist the committed destination before any fallible token storage or
    // shutdown. A subsequent sign-in can resume without repeating the restore.
    {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned")?;
        cfg.pending_cloud_pairing = Some(outcome.clone());
        cfg.unconfirmed_cloud_import_url = None;
        save_state_config(&state, &cfg).map_err(|_| {
            format!("Imported at {workspace_url}. Pair this existing workspace to continue.")
        })?;
    }
    if sidecar_res["pairingRequired"] == false {
        let personal_token = sidecar_res["personalToken"]
            .as_str()
            .filter(|token| !token.is_empty())
            .ok_or("Desktop pairing token missing")?;
        let fresh_session_id = generate_webview_session_id()?;
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        if let Some(existing) = cfg.workspaces.iter().find(|w| w.id == migrated_ws_id)
            && existing.base_url != workspace_url
        {
            return Err(format!(
                "Migrated workspace id '{migrated_ws_id}' conflicts with existing paired workspace origin"
            ));
        }
        set_paired_workspace_token(state.token_store.as_ref(), &migrated_ws_id, personal_token)?;
        if let Some(existing) = cfg.workspaces.iter_mut().find(|w| w.id == migrated_ws_id) {
            existing.name = workspace_name;
            existing.base_url = workspace_url.clone();
            existing.session_id = Some(fresh_session_id);
        } else {
            cfg.workspaces.push(PairedWorkspaceRecord {
                id: migrated_ws_id.clone(),
                name: workspace_name,
                base_url: workspace_url.clone(),
                console_origin: None,
                oidc_origin: None,
                session_id: Some(fresh_session_id),
            });
        }
        finish_cloud_pairing(&state, &mut cfg, &workspace_url)?;
        outcome.pairing_required = false;
        drop(cfg);
        if let Ok(mut pending) = state.pending_handoffs.lock() {
            pending.remove(&migrated_ws_id);
        }
        close_workspace_child_webview(&app, &state, &workspace_window_label(&migrated_ws_id), true);
    }

    let existing_local_cfg = load_local_config(state.pg_supervisor.data_dir());
    save_local_config(
        state.pg_supervisor.data_dir(),
        &LocalModeConfig {
            mode: "paired".to_string(),
            preferred_web_port: existing_local_cfg.preferred_web_port,
        },
    )?;

    stop_local_mode_inner(Some(&app), &state).await?;
    sync_sidecar(&state).await?;

    Ok(outcome)
}

fn list_granted_folders_in_config(
    cfg: &DesktopConfig,
    workspace_id: Option<&str>,
    member_id: Option<&str>,
) -> Result<Vec<String>, String> {
    match workspace_id {
        Some(raw_ws_id) => {
            let ws_id = raw_ws_id.trim();
            validate_paired_workspace_id(ws_id)?;
            Ok(list_scoped_folder_paths(
                &cfg.scoped_granted_folders,
                ws_id,
                member_id,
            ))
        }
        None => Ok(cfg.granted_folders.clone()),
    }
}

fn adopt_unresolved_granted_folder_in_config(
    cfg: &mut DesktopConfig,
    config_path: &Path,
    path: &str,
    workspace_id: &str,
    explicit_member_id: &str,
) -> Result<bool, String> {
    let canonical_str = validate_granted_folder_path(path)?;
    let ws_id = workspace_id.trim();
    validate_paired_workspace_id(ws_id)?;
    let norm_member = normalize_grant_member_id(Some(explicit_member_id));
    if norm_member.is_empty() {
        return Err(
            "Explicit authenticated member_id is required to adopt an unresolved grant".to_string(),
        );
    }

    let had_unresolved = cfg.scoped_granted_folders.iter().any(|g| {
        g.workspace_connection_id.trim() == ws_id
            && normalize_grant_member_id(Some(&g.member_id)).is_empty()
            && g.path == canonical_str
    });
    if !had_unresolved {
        return Ok(false);
    }

    cfg.scoped_granted_folders.retain(|g| {
        !(g.workspace_connection_id.trim() == ws_id
            && normalize_grant_member_id(Some(&g.member_id)).is_empty()
            && g.path == canonical_str)
    });
    let explicit_exists = cfg.scoped_granted_folders.iter().any(|g| {
        g.workspace_connection_id.trim() == ws_id
            && normalize_grant_member_id(Some(&g.member_id)) == norm_member
            && g.path == canonical_str
    });
    if !explicit_exists {
        cfg.scoped_granted_folders.push(ScopedGrantedFolder {
            workspace_connection_id: ws_id.to_string(),
            member_id: norm_member,
            path: canonical_str,
        });
    }
    save_config(config_path, cfg)?;
    Ok(true)
}

fn add_granted_folder_in_config(
    cfg: &mut DesktopConfig,
    config_path: &Path,
    path: &str,
    workspace_id: Option<&str>,
    member_id: Option<&str>,
) -> Result<Vec<String>, String> {
    let canonical_str = validate_granted_folder_path(path)?;
    match workspace_id {
        Some(raw_ws_id) => {
            let ws_id = raw_ws_id.trim();
            validate_paired_workspace_id(ws_id)?;
            let norm_member = normalize_grant_member_id(member_id);

            let adopted = if !norm_member.is_empty() {
                adopt_unresolved_granted_folder_in_config(
                    cfg,
                    config_path,
                    &canonical_str,
                    ws_id,
                    &norm_member,
                )?
            } else {
                false
            };

            if !adopted {
                let exact_exists = cfg.scoped_granted_folders.iter().any(|g| {
                    g.workspace_connection_id.trim() == ws_id
                        && normalize_grant_member_id(Some(&g.member_id)) == norm_member
                        && g.path == canonical_str
                });
                if !exact_exists {
                    cfg.scoped_granted_folders.push(ScopedGrantedFolder {
                        workspace_connection_id: ws_id.to_string(),
                        member_id: norm_member.clone(),
                        path: canonical_str,
                    });
                    save_config(config_path, cfg)?;
                }
            }
            Ok(list_scoped_folder_paths(
                &cfg.scoped_granted_folders,
                ws_id,
                Some(&norm_member),
            ))
        }
        None => {
            if !cfg.granted_folders.contains(&canonical_str) {
                cfg.granted_folders.push(canonical_str);
                save_config(config_path, cfg)?;
            }
            Ok(cfg.granted_folders.clone())
        }
    }
}

fn remove_granted_folder_in_config(
    cfg: &mut DesktopConfig,
    config_path: &Path,
    path: &str,
    workspace_id: Option<&str>,
    member_id: Option<&str>,
) -> Result<Vec<String>, String> {
    let trimmed = path.trim();
    let canonical_opt = fs::canonicalize(trimmed)
        .ok()
        .and_then(|p| p.to_str().map(ToString::to_string));
    match workspace_id {
        Some(raw_ws_id) => {
            let ws_id = raw_ws_id.trim();
            validate_paired_workspace_id(ws_id)?;
            let before_len = cfg.scoped_granted_folders.len();
            cfg.scoped_granted_folders.retain(|g| {
                let path_matches = g.path == path
                    || g.path == trimmed
                    || canonical_opt.as_deref().is_some_and(|c| g.path == c);
                !(path_matches && scoped_grant_matches(g, ws_id, member_id))
            });
            if cfg.scoped_granted_folders.len() != before_len {
                save_config(config_path, cfg)?;
            }
            Ok(list_scoped_folder_paths(
                &cfg.scoped_granted_folders,
                ws_id,
                member_id,
            ))
        }
        None => {
            let before_len = cfg.granted_folders.len();
            cfg.granted_folders
                .retain(|f| f != path && canonical_opt.as_deref() != Some(f.as_str()));
            if cfg.granted_folders.len() != before_len {
                save_config(config_path, cfg)?;
            }
            Ok(cfg.granted_folders.clone())
        }
    }
}

#[tauri::command]
fn desktop_list_granted_folders<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    workspace_id: Option<String>,
    member_id: Option<String>,
) -> Result<Vec<String>, String> {
    assert_main_cockpit_caller(&webview)?;
    let cfg = state
        .config
        .lock()
        .map_err(|_| "Desktop config lock poisoned".to_string())?;
    list_granted_folders_in_config(&cfg, workspace_id.as_deref(), member_id.as_deref())
}

#[tauri::command]
fn desktop_list_scoped_granted_folders<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<ScopedGrantedFolder>, String> {
    assert_main_cockpit_caller(&webview)?;
    let cfg = state
        .config
        .lock()
        .map_err(|_| "Desktop config lock poisoned".to_string())?;
    Ok(cfg.scoped_granted_folders.clone())
}

pub fn validate_granted_folder_path(raw_path: &str) -> Result<String, String> {
    use std::path::Component;

    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("Granted folder path is required".to_string());
    }
    let candidate = Path::new(trimmed);
    if !candidate.is_absolute() {
        return Err("Granted folder path must be absolute".to_string());
    }
    if candidate
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("Granted folder path must not contain '..' traversal".to_string());
    }
    let canonical =
        fs::canonicalize(candidate).map_err(|e| format!("Selected folder does not exist: {e}"))?;
    if canonical
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("Canonical granted folder path must not contain '..'".to_string());
    }
    if !canonical.is_dir() {
        return Err("Selected path must be a directory".to_string());
    }
    canonical
        .to_str()
        .map(|s| s.to_string())
        .ok_or_else(|| "Folder path must be valid UTF-8".to_string())
}

#[tauri::command]
async fn desktop_add_granted_folder<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    path: String,
    workspace_id: Option<String>,
    member_id: Option<String>,
) -> Result<Vec<String>, String> {
    assert_main_cockpit_caller(&webview)?;
    ensure_config_writable(&state)?;

    let (returned, legacy_all, scoped_all) = {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        let returned = add_granted_folder_in_config(
            &mut cfg,
            &state.config_path,
            &path,
            workspace_id.as_deref(),
            member_id.as_deref(),
        )?;
        (
            returned,
            cfg.granted_folders.clone(),
            cfg.scoped_granted_folders.clone(),
        )
    };

    state
        .sidecar
        .set_granted_folders(&legacy_all, &scoped_all)
        .await?;
    Ok(returned)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PrepareCloneFolderResult {
    target_dir: String,
    granted_folders: Vec<String>,
}

fn validate_clone_repo_name(raw_name: &str) -> Result<&str, String> {
    let trimmed = raw_name.trim();
    if trimmed.is_empty()
        || trimmed.len() > 120
        || trimmed == "."
        || trimmed == ".."
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return Err(format!("Invalid repository directory name: {raw_name}"));
    }
    Ok(trimmed)
}

fn prepare_clone_folder_in_config(
    cfg: &mut DesktopConfig,
    config_path: &Path,
    parent_dir: &str,
    repo_name: &str,
    workspace_id: Option<&str>,
    member_id: Option<&str>,
) -> Result<PrepareCloneFolderResult, String> {
    let canonical_parent = validate_granted_folder_path(parent_dir)?;
    let safe_repo = validate_clone_repo_name(repo_name)?;
    let target_path = Path::new(&canonical_parent).join(safe_repo);
    if fs::symlink_metadata(&target_path).is_ok() {
        return Err(format!(
            "Target directory already exists: {}",
            target_path.display()
        ));
    }
    fs::create_dir(&target_path)
        .map_err(|e| format!("Failed to create clone directory {}: {e}", target_path.display()))?;
    let target_str = match target_path.to_str() {
        Some(s) => s.to_string(),
        None => {
            let _ = fs::remove_dir(&target_path);
            return Err("Clone target path must be valid UTF-8".to_string());
        }
    };
    let granted_folders = match add_granted_folder_in_config(
        cfg,
        config_path,
        &target_str,
        workspace_id,
        member_id,
    ) {
        Ok(list) => list,
        Err(err) => {
            let _ = fs::remove_dir(&target_path);
            return Err(err);
        }
    };
    let canonical_target =
        fs::canonicalize(&target_path).unwrap_or_else(|_| target_path.clone());
    let canonical_target_str = canonical_target
        .to_str()
        .map(|s| s.to_string())
        .unwrap_or(target_str);
    Ok(PrepareCloneFolderResult {
        target_dir: canonical_target_str,
        granted_folders,
    })
}

#[tauri::command]
async fn desktop_prepare_clone_folder<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    parent_dir: String,
    repo_name: String,
    workspace_id: Option<String>,
    member_id: Option<String>,
) -> Result<PrepareCloneFolderResult, String> {
    assert_main_cockpit_caller(&webview)?;
    ensure_config_writable(&state)?;

    let (result, legacy_all, scoped_all) = {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        let result = prepare_clone_folder_in_config(
            &mut cfg,
            &state.config_path,
            &parent_dir,
            &repo_name,
            workspace_id.as_deref(),
            member_id.as_deref(),
        )?;
        (
            result,
            cfg.granted_folders.clone(),
            cfg.scoped_granted_folders.clone(),
        )
    };

    state
        .sidecar
        .set_granted_folders(&legacy_all, &scoped_all)
        .await?;
    Ok(result)
}

#[tauri::command]
async fn desktop_remove_granted_folder<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    path: String,
    workspace_id: Option<String>,
    member_id: Option<String>,
) -> Result<Vec<String>, String> {
    assert_main_cockpit_caller(&webview)?;
    ensure_config_writable(&state)?;
    let (returned, legacy_all, scoped_all) = {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        let returned = remove_granted_folder_in_config(
            &mut cfg,
            &state.config_path,
            &path,
            workspace_id.as_deref(),
            member_id.as_deref(),
        )?;
        (
            returned,
            cfg.granted_folders.clone(),
            cfg.scoped_granted_folders.clone(),
        )
    };

    state
        .sidecar
        .set_granted_folders(&legacy_all, &scoped_all)
        .await?;
    Ok(returned)
}

#[tauri::command]
async fn desktop_probe_clis<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
) -> Result<Value, String> {
    assert_main_cockpit_caller(&webview)?;
    state
        .sidecar
        .send_command("probe_clis", serde_json::json!({}))
        .await
}

#[tauri::command]
async fn desktop_list_approvals<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    workspace_id: Option<String>,
) -> Result<Value, String> {
    assert_main_cockpit_caller(&webview)?;
    state
        .sidecar
        .send_command(
            "list_approvals",
            serde_json::json!({ "workspaceId": workspace_id }),
        )
        .await
}

#[tauri::command]
async fn desktop_resolve_approval<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    input: ResolveApprovalInput,
) -> Result<Value, String> {
    assert_main_cockpit_caller(&webview)?;
    if input.decision != "approve"
        && input.decision != "reject"
        && input.decision != "veto"
        && input.decision != "run_now"
    {
        return Err("Decision must be 'approve', 'reject', 'veto', or 'run_now'".to_string());
    }
    state
        .sidecar
        .send_command(
            "resolve_approval",
            serde_json::json!({
                "workspaceId": input.workspace_id,
                "approvalId": input.approval_id,
                "decision": input.decision,
                "expectedVersion": input.expected_version,
                "note": input.note,
            }),
        )
        .await
}

#[tauri::command]
async fn desktop_list_automations<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    workspace_id: Option<String>,
) -> Result<Value, String> {
    assert_main_cockpit_caller(&webview)?;
    state
        .sidecar
        .send_command(
            "list_automations",
            serde_json::json!({ "workspaceId": workspace_id }),
        )
        .await
}

#[tauri::command]
async fn desktop_list_runs<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    workspace_id: Option<String>,
) -> Result<Value, String> {
    assert_main_cockpit_caller(&webview)?;
    state
        .sidecar
        .send_command(
            "list_runs",
            serde_json::json!({ "workspaceId": workspace_id }),
        )
        .await
}

#[tauri::command]
async fn desktop_set_provider_overrides<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    overrides: HashMap<String, String>,
) -> Result<HashMap<String, String>, String> {
    assert_main_cockpit_caller(&webview)?;
    let mut validated: HashMap<String, String> = HashMap::new();
    for (raw_provider, raw_path) in overrides {
        let provider_id = validate_provider_id(&raw_provider).map_err(|e| e.to_string())?;
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            continue;
        }
        let valid_path =
            validate_override_binary_path(provider_id, Path::new(trimmed)).map_err(|e| e.to_string())?;
        validated.insert(
            provider_id.to_string(),
            valid_path.to_string_lossy().into_owned(),
        );
    }

    {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        cfg.provider_overrides = validated.clone();
        save_state_config(&state, &cfg)?;
    }
    state.sidecar.set_provider_overrides(validated.clone());

    if state.sidecar.is_running().await
        && let Err(err) = state
            .sidecar
            .send_command(
                "set_provider_overrides",
                serde_json::json!({ "providerOverrides": validated }),
            )
            .await
        && !err.contains("Unknown sidecar method")
    {
        return Err(err);
    }

    Ok(validated)
}

#[tauri::command]
async fn desktop_open_external_url<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    url: String,
) -> Result<(), String> {
    assert_main_cockpit_caller(&webview)?;
    let matches_active_oauth = state
        .oauth_flow
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().and_then(|f| f.authorize_url.clone()))
        .is_some_and(|active| active == url.trim());
    if matches_active_oauth {
        return open_url_in_os_browser(url.trim());
    }
    let parsed = validate_external_https_url(&url)?;
    open_url_in_os_browser(parsed.as_str())
}

#[tauri::command]
async fn desktop_thread_rpc<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    method: String,
    params: Value,
    on_event: Option<tauri::ipc::JavaScriptChannelId>,
) -> Result<Value, String> {
    assert_main_cockpit_caller(&webview)?;
    let valid_method = validate_thread_rpc_method(&method)?;
    if valid_method == "sidecar.retry" {
        state.sidecar.retry_from_degraded().await?;
        return Ok(serde_json::json!({
            "ok": true,
            "status": "ready",
            "generation": state.sidecar.generation(),
        }));
    }
    if matches!(
        valid_method,
        "thread.get" | "thread.markRead" | "thread.subscribe"
    ) && let Some(tid) = params.get("threadId").and_then(|v| v.as_str())
    {
        clear_thread_notification_cooldowns(&state.notification_cooldowns, Some(tid));
    }
    let channel = on_event.map(|id| id.channel_on(webview));
    state
        .sidecar
        .send_thread_rpc(valid_method, params, channel)
        .await
}

#[tauri::command]
fn desktop_get_notification_prefs<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
) -> Result<DesktopPrefsResponse, String> {
    assert_main_cockpit_caller(&webview)?;
    let cfg = state
        .config
        .lock()
        .map_err(|_| "Desktop config lock poisoned".to_string())?;
    Ok(DesktopPrefsResponse {
        prefs: cfg.notifications.clone(),
        keep_running_in_tray: cfg.keep_running_in_tray,
    })
}

#[tauri::command]
fn desktop_set_notification_prefs<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    prefs: NotificationPrefs,
    keep_running_in_tray: Option<bool>,
) -> Result<DesktopPrefsResponse, String> {
    assert_main_cockpit_caller(&webview)?;
    let mut cfg = state
        .config
        .lock()
        .map_err(|_| "Desktop config lock poisoned".to_string())?;
    cfg.notifications = prefs;
    if let Some(keep) = keep_running_in_tray {
        cfg.keep_running_in_tray = keep;
    }
    save_state_config(&state, &cfg)?;
    Ok(DesktopPrefsResponse {
        prefs: cfg.notifications.clone(),
        keep_running_in_tray: cfg.keep_running_in_tray,
    })
}

#[tauri::command]
fn desktop_set_attention_badge<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    count: usize,
) -> Result<(), String> {
    assert_main_cockpit_caller(&webview)?;
    state.attention_count.store(count, Ordering::SeqCst);
    if state.shutting_down.load(Ordering::SeqCst) {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    if let Some(win) = webview.app_handle().get_window("main") {
        let badge = if count > 0 {
            Some(i64::try_from(count).unwrap_or(i64::MAX))
        } else {
            None
        };
        let _ = win.set_badge_count(badge);
    }
    refresh_tray_status(&state);
    Ok(())
}

#[tauri::command]
fn desktop_list_byok_credentials<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<ByokCredentialStatus>, String> {
    assert_main_cockpit_caller(&webview)?;
    list_byok_credential_statuses(state.token_store.as_ref())
}

#[tauri::command]
async fn desktop_set_byok_credential<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    provider_id: String,
    api_key: String,
) -> Result<ByokCredentialStatus, String> {
    assert_main_cockpit_caller(&webview)?;
    let valid_provider = validate_allowed_byok_provider_id(&provider_id)?;
    let trimmed_key = api_key.trim();
    if trimmed_key.is_empty() {
        return Err("API key must not be empty".to_string());
    }
    if trimmed_key.chars().any(char::is_control) {
        return Err("API key must not contain control characters".to_string());
    }

    set_byok_credential(state.token_store.as_ref(), valid_provider, trimmed_key)?;
    let key_hint = format_byok_key_hint(trimmed_key);

    let creds_map = collect_byok_credentials_map(state.token_store.as_ref());
    state.sidecar.push_byok_credentials(creds_map).await?;

    Ok(ByokCredentialStatus {
        provider_id: valid_provider.to_string(),
        configured: true,
        key_hint: Some(key_hint),
    })
}

#[tauri::command]
async fn desktop_delete_byok_credential<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    provider_id: String,
) -> Result<(), String> {
    assert_main_cockpit_caller(&webview)?;
    let valid_provider = validate_allowed_byok_provider_id(&provider_id)?;
    delete_byok_credential(state.token_store.as_ref(), valid_provider)?;

    let creds_map = collect_byok_credentials_map(state.token_store.as_ref());
    state.sidecar.push_byok_credentials(creds_map).await?;
    Ok(())
}

#[tauri::command]
async fn desktop_import_legacy_keychain_secrets<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
) -> Result<LegacyImportResult, String> {
    assert_main_cockpit_caller(&webview)?;
    let _local_guard = state.local_mode_lock.lock().await;
    if state.shutting_down.load(Ordering::SeqCst) {
        return Err("Desktop application is shutting down".to_string());
    }
    ensure_config_writable(&state)?;
    if !state.token_store.is_available() {
        return Err(state.token_store.availability_error().unwrap_or_else(|| {
            "Active secret store is unavailable; resolve recovery before importing legacy Keychain secrets."
                .to_string()
        }));
    }

    let (known_workspace_ids, existing_config_id) = {
        let cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        let ids: Vec<String> = cfg.workspaces.iter().map(|w| w.id.clone()).collect();
        (ids, cfg.local_installation_id.clone())
    };

    let token_store = Arc::clone(&state.token_store);
    let import_res = tokio::task::spawn_blocking(move || {
        let legacy_reader = OsLegacyKeyringReader::new();
        import_legacy_keychain_into_store(
            &legacy_reader,
            token_store.as_ref(),
            &known_workspace_ids,
            existing_config_id.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Legacy Keychain import task failed: {e}"))??;

    if let Some(ref imported_id) = import_res.imported_installation_id
        && is_valid_installation_id(imported_id)
    {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        if cfg.local_installation_id.is_none() {
            cfg.local_installation_id = Some(imported_id.clone());
            save_state_config(&state, &cfg)?;
        }
    }

    if state.sidecar.is_running().await {
        let _ = sync_sidecar(&state).await;
        let creds_map = collect_byok_credentials_map(state.token_store.as_ref());
        let _ = state.sidecar.push_byok_credentials(creds_map).await;
    }

    Ok(import_res)
}

#[tauri::command]
async fn desktop_check_for_update<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    app: AppHandle<R>,
) -> Result<updater::DesktopUpdateStatus, String> {
    assert_main_cockpit_caller(&webview)?;
    updater::check_for_update(&app).await
}

#[tauri::command]
async fn desktop_install_update<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
) -> Result<updater::DesktopUpdateInstallResult, String> {
    assert_main_cockpit_caller(&webview)?;
    if !updater::is_updater_configured_from_config(app.config()) {
        return Err("Automatic updates are not configured in this build".to_string());
    }
    if state.migration_in_flight.load(Ordering::SeqCst) {
        return Err(
            "Cannot install an update while a workspace cloud migration is in progress."
                .to_string(),
        );
    }
    let Some(_update_guard) = AtomicFlagGuard::acquire(&state.update_in_flight) else {
        return Err("An update installation is already in progress.".to_string());
    };

    // Download and Ed25519-verify the update package BEFORE stopping any running local services
    // so network or signature errors never disrupt an active local workspace.
    let Some((update, bytes)) = updater::download_verified_update(&app).await? else {
        return Ok(updater::DesktopUpdateInstallResult {
            installed: false,
            version: None,
            restarting: false,
        });
    };

    // Stop embedded PostgreSQL and Local Mode cleanly and verify shutdown succeeds before
    // letting the installer replace application files (especially Windows NSIS, which exits
    // the process inside `update.install`).
    let _local_guard = state.local_mode_lock.lock().await;
    if state.migration_in_flight.load(Ordering::SeqCst) {
        return Err(
            "Cannot install an update while a workspace cloud migration is in progress."
                .to_string(),
        );
    }
    if is_local_mode_active(&state) {
        let _ = state
            .sidecar
            .send_command_if_initialized(
                "stop_local_workspace",
                serde_json::json!({}),
                Duration::from_secs(5),
            )
            .await;
        state
            .pg_supervisor
            .stop_pg17_bounded(Duration::from_secs(5))
            .await
            .map_err(|err| {
                format!(
                    "Unable to stop embedded PostgreSQL cleanly before installing update: {err}"
                )
            })?;
        clear_local_runtime_state(&state);
    }

    state.explicit_quit.store(true, Ordering::SeqCst);
    shutdown_all_services(&state).await;

    update
        .install(bytes)
        .map_err(|e| format!("Failed to install verified update: {e}"))?;

    app.restart();
}

#[tauri::command]
async fn desktop_reset_secret_storage_recovery<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Arc<AppState>>,
    confirm: bool,
) -> Result<SecretStorageRecoveryResetResult, String> {
    assert_main_cockpit_caller(&webview)?;
    if !confirm {
        return Err(
            "Explicit confirmation is required to reset secret storage recovery".to_string(),
        );
    }
    let _local_guard = state.local_mode_lock.lock().await;
    if state.shutting_down.load(Ordering::SeqCst) {
        return Err("Desktop application is shutting down".to_string());
    }
    if is_local_mode_active(&state) {
        return Err("Stop Local Mode before resetting secret storage recovery".to_string());
    }
    ensure_config_writable(&state)?;

    let cluster_state = state.pg_supervisor.inspect_cluster_state();
    let cluster_absent = matches!(cluster_state, Ok(PgClusterState::Absent));
    let cluster_initialized = matches!(cluster_state, Ok(ref s) if s.is_initialized());
    let store_available = state.token_store.is_available();

    {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        cfg.secret_storage_backend = None;
        if store_available && cluster_absent && cfg.local_installation_id.is_none() {
            cfg.local_installation_id = Some(generate_installation_id()?);
        }
        save_state_config(&state, &cfg)?;
    }

    let relaunch_required = !store_available;
    let message = if relaunch_required {
        "Cleared the saved secret storage backend pin. Relaunch OwnEverything Desktop to start fresh on this build's secret store (existing paired workspace tokens and BYOK keys will need to be re-entered or re-imported).".to_string()
    } else if cluster_initialized && !has_local_secrets(state.token_store.as_ref()) {
        format!(
            "Cleared the saved secret storage backend pin. Your existing PostgreSQL database at '{}' still requires its original local keys; import legacy Keychain secrets or archive/move that data directory before re-initializing Local Mode.",
            state.pg_supervisor.data_dir().display()
        )
    } else {
        "Secret storage recovery state has been reset. You can continue setting up Local Mode or pairing workspaces.".to_string()
    };

    Ok(SecretStorageRecoveryResetResult {
        ok: true,
        relaunch_required,
        message,
        status: build_local_mode_status(&state),
    })
}

fn open_url_in_os_browser(url: &str) -> Result<(), String> {
    use std::process::{Command, Stdio};

    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("/usr/bin/open");
        c.arg(url);
        c
    };
    #[cfg(target_os = "linux")]
    let mut cmd = {
        let mut c = Command::new("xdg-open");
        c.arg(url);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", url]);
        c
    };
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    return Err("Opening external URLs is not supported on this platform".to_string());

    #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
    {
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to launch system browser: {e}"))?;
        Ok(())
    }
}

fn reset_local_runtime_on_sidecar_stop(local_runtime: &Mutex<LocalRuntimeState>) {
    if let Ok(mut rt) = local_runtime.lock() {
        rt.node_running = false;
        rt.local_origin = None;
        rt.mcp_url = None;
        rt.session_id = None;
    }
}

fn restore_main_window<R: tauri::Runtime>(app_handle: &AppHandle<R>) {
    if let Some(win) = app_handle.get_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn refresh_tray_status(state: &AppState) {
    if state.shutting_down.load(Ordering::SeqCst) {
        return;
    }
    let active_turns = state.sidecar.active_turns();
    let keep_awake_active = state.keep_awake.is_active();
    let attention_count = state.attention_count.load(Ordering::SeqCst);
    let label = format_tray_status_label(active_turns, keep_awake_active, attention_count);
    let status_item = state
        .tray_handles
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|h| h.status_item.clone()));
    if let Some(item) = status_item {
        let _ = item.set_text(label);
    }
}

fn handle_active_turns_update<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    count: usize,
) {
    if state.shutting_down.load(Ordering::SeqCst) {
        return;
    }
    let keep_awake_active = state.keep_awake.sync_active_turns(count);
    refresh_tray_status(state);
    let _ = app.emit_to(
        "main",
        "desktop://active-turns",
        serde_json::json!({
            "activeTurnsCount": count,
            "keepAwakeActive": keep_awake_active,
        }),
    );
}

fn is_main_window_visible_and_focused<R: tauri::Runtime>(app: &AppHandle<R>) -> bool {
    let Some(win) = app.get_window("main") else {
        return false;
    };
    win.is_visible().unwrap_or(false) && win.is_focused().unwrap_or(false)
}

#[allow(clippy::too_many_arguments)]
fn dispatch_desktop_notification<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &Arc<AppState>,
    kind: NotificationKind,
    title: &str,
    raw_body: &str,
    dedup_key: Option<&str>,
    workspace_id: Option<&str>,
    view: &str,
    thread_id: Option<&str>,
) {
    if state.shutting_down.load(Ordering::SeqCst) {
        return;
    }
    let prefs = match state.config.lock() {
        Ok(cfg) => cfg.notifications.clone(),
        Err(_) => return,
    };
    let main_visible_and_focused = is_main_window_visible_and_focused(app);
    let allowed = match state.notification_cooldowns.lock() {
        Ok(mut cooldowns) => should_dispatch_os_notification(
            &prefs,
            kind,
            main_visible_and_focused,
            dedup_key,
            &mut cooldowns,
            Instant::now(),
        ),
        Err(_) => false,
    };
    if !allowed {
        return;
    }

    let safe_title = sanitize_notification_body(title);
    let safe_body = sanitize_notification_body(raw_body);
    let mut builder = app
        .notification()
        .builder()
        .title(safe_title)
        .body(safe_body)
        .extra("view", view);
    if let Some(ws) = workspace_id.filter(|s| !s.is_empty()) {
        builder = builder.extra("workspaceId", ws);
    }
    if let Some(tid) = thread_id.filter(|s| !s.is_empty()) {
        builder = builder.extra("threadId", tid);
    }
    let _ = builder.show();
}

fn format_approval_notification(payload: &Value) -> (String, String) {
    let ws_name = payload
        .get("workspaceName")
        .and_then(|v| v.as_str())
        .unwrap_or("Workspace");
    let action = payload
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("approval");
    let step_title = payload.get("stepTitle").and_then(|v| v.as_str());
    let raw_body = if let Some(step) = step_title {
        format!("{step} ({action})")
    } else {
        format!("Pending approval: {action}")
    };
    (
        sanitize_notification_body(&format!("Approval needed — {ws_name}")),
        sanitize_notification_body(&raw_body),
    )
}

fn handle_sidecar_event<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &Arc<AppState>,
    event: &str,
    payload: Value,
) {
    if state.shutting_down.load(Ordering::SeqCst) {
        return;
    }
    match event {
        "sync_state" => {
            if let Ok(sync_state) = serde_json::from_value::<WorkspaceSyncState>(payload.clone())
                && let Ok(mut map) = state.sync_states.lock()
            {
                map.insert(sync_state.workspace_id.clone(), sync_state);
            }
            let _ = app.emit_to("main", "desktop://sync-state", payload);
        }
        "approval_notification" => {
            let (title, body) = format_approval_notification(&payload);
            let workspace_id = payload.get("workspaceId").and_then(|v| v.as_str());
            let thread_id = payload.get("threadId").and_then(|v| v.as_str());
            let dedup_key = payload
                .get("approvalId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|id| format!("approval:{id}"));
            dispatch_desktop_notification(
                app,
                state,
                NotificationKind::Attention,
                &title,
                &body,
                dedup_key.as_deref(),
                workspace_id,
                "approvals",
                thread_id,
            );
            let _ = app.emit_to("main", "desktop://approval-notification", payload);
        }
        "thread_notification" => {
            let kind_str = payload
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("attention");
            let kind = NotificationKind::from_str(kind_str);
            let title = payload
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("Thread update");
            let raw_body = payload
                .get("body")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let workspace_id = payload.get("workspaceId").and_then(|v| v.as_str());
            let thread_id = payload.get("threadId").and_then(|v| v.as_str());
            let dedup_key = thread_id
                .filter(|s| !s.is_empty())
                .map(|tid| format!("thread:{tid}"));
            dispatch_desktop_notification(
                app,
                state,
                kind,
                title,
                raw_body,
                dedup_key.as_deref(),
                workspace_id,
                "threads",
                thread_id,
            );
            let _ = app.emit_to("main", "desktop://thread-notification", payload);
        }
        "run_update" => {
            let _ = app.emit_to("main", "desktop://run-update", payload);
        }
        "invalidation" => {
            let _ = app.emit_to("main", "desktop://invalidation", payload);
        }
        "migration_progress" => {
            if payload["step"] == "upload"
                && let Some(url) = payload["destination"].as_str()
                && remember_cloud_upload(state, url).is_err()
            {
                let _ = app.emit_to("main", "desktop://migration-progress", serde_json::json!({
                    "step": "upload",
                    "message": format!("Uploading to {url}. Save this address in case you need to pair later."),
                }));
                return;
            }
            if payload["stoppingLocal"] == true {
                clear_local_runtime_state(state);
                close_workspace_child_webview(app, state, LOCAL_WORKSPACE_WINDOW_LABEL, true);
            }
            let _ = app.emit_to("main", "desktop://migration-progress", payload);
        }
        "sidecar_exited" => {
            reset_local_runtime_on_sidecar_stop(&state.local_runtime);
            if let Ok(mut pending) = state.pending_handoffs.lock() {
                pending.remove("local");
            }
            close_workspace_child_webview(app, state, LOCAL_WORKSPACE_WINDOW_LABEL, true);
        }
        "sidecar_status" => {
            if payload
                .get("status")
                .and_then(|v| v.as_str())
                .is_some_and(|s| matches!(s, "restarting" | "degraded" | "stopped"))
            {
                reset_local_runtime_on_sidecar_stop(&state.local_runtime);
                if let Ok(mut pending) = state.pending_handoffs.lock() {
                    pending.remove("local");
                }
                close_workspace_child_webview(app, state, LOCAL_WORKSPACE_WINDOW_LABEL, true);
            }
            let _ = app.emit_to("main", "desktop://sidecar-status", payload);
        }
        _ => {}
    }
}

fn build_app_menu<R: tauri::Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app)?;
    let reload_item = MenuItemBuilder::with_id("reload_workspace", "Reload Workspace")
        .accelerator("CmdOrCtrl+R")
        .build(app)?;
    let mut added_to_view = false;
    if let Ok(items) = menu.items() {
        for item in items {
            if let MenuItemKind::Submenu(submenu) = item
                && submenu.text().ok().as_deref() == Some("View")
            {
                let _ = submenu.prepend(&reload_item);
                added_to_view = true;
                break;
            }
        }
    }
    if !added_to_view {
        let view_submenu = Submenu::with_items(app, "View", true, &[&reload_item])?;
        let _ = menu.append(&view_submenu);
    }
    Ok(menu)
}

fn setup_tray_icon(app: &AppHandle, state: Arc<AppState>) -> Option<TrayMenuHandles> {
    let status_item = MenuItemBuilder::with_id("tray_status", "Idle")
        .enabled(false)
        .build(app)
        .ok()?;
    let sep1 = PredefinedMenuItem::separator(app).ok()?;
    let open_item = MenuItemBuilder::with_id("open_cockpit", "Open Cockpit")
        .build(app)
        .ok()?;
    let new_thread_item = MenuItemBuilder::with_id("new_thread", "New thread")
        .build(app)
        .ok()?;
    let approvals_item = MenuItemBuilder::with_id("open_approvals", "Approvals")
        .build(app)
        .ok()?;
    let sep2 = PredefinedMenuItem::separator(app).ok()?;
    let quit_item = MenuItemBuilder::with_id("quit", "Quit OwnEverything Desktop")
        .build(app)
        .ok()?;
    let menu = MenuBuilder::new(app)
        .items(&[
            &status_item,
            &sep1,
            &open_item,
            &new_thread_item,
            &approvals_item,
            &sep2,
            &quit_item,
        ])
        .build()
        .ok()?;

    let mut builder = TrayIconBuilder::with_id("oe-desktop-tray")
        .tooltip("OwnEverything Desktop")
        .menu(&menu)
        .on_menu_event(move |app_handle, event| {
            if state.shutting_down.load(Ordering::SeqCst) {
                return;
            }
            match event.id().as_ref() {
                "open_cockpit" => {
                    restore_main_window(app_handle);
                }
                "new_thread" => {
                    restore_main_window(app_handle);
                    let _ = app_handle.emit_to(
                        "main",
                        "desktop://tray-action",
                        serde_json::json!({ "action": "new_thread" }),
                    );
                }
                "open_approvals" => {
                    restore_main_window(app_handle);
                    let _ = app_handle.emit_to(
                        "main",
                        "desktop://tray-action",
                        serde_json::json!({ "action": "approvals" }),
                    );
                }
                "quit" => {
                    state.explicit_quit.store(true, Ordering::SeqCst);
                    app_handle.exit(0);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let Some(st) = tray.app_handle().try_state::<Arc<AppState>>()
                && st.shutting_down.load(Ordering::SeqCst)
            {
                return;
            }
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                restore_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    let tray = builder.build(app).ok()?;
    Some(TrayMenuHandles {
        _tray: tray,
        status_item,
    })
}

fn resolve_smoke_resource_dir() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        #[cfg(target_os = "macos")]
        if let Some(macos_dir) = exe.parent()
            && macos_dir.file_name().and_then(|n| n.to_str()) == Some("MacOS")
            && let Some(contents_dir) = macos_dir.parent()
        {
            let resources = contents_dir.join("Resources");
            if resources.is_dir() {
                return Some(resources);
            }
        }
        if let Some(exe_dir) = exe.parent() {
            let sibling_resources = exe_dir.join("resources");
            if sibling_resources.is_dir() {
                return Some(sibling_resources);
            }
            // On Windows (NSIS/MSI), Tauri places bundled resources directly beside the executable.
            if exe_dir.join("sidecar").is_dir() && exe_dir.join("postgres").is_dir() {
                return Some(exe_dir.to_path_buf());
            }
        }
    }
    #[cfg(debug_assertions)]
    {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        if manifest_dir.is_dir() {
            return Some(manifest_dir);
        }
    }
    None
}

#[derive(Default)]
struct SmokeEphemeralTokenStore {
    entries: Mutex<HashMap<String, String>>,
}

impl TokenStore for SmokeEphemeralTokenStore {
    fn set_token(&self, workspace_id: &str, token: &str) -> Result<(), String> {
        let mut map = self
            .entries
            .lock()
            .map_err(|_| "Smoke token store lock poisoned".to_string())?;
        map.insert(workspace_id.to_string(), token.to_string());
        Ok(())
    }

    fn get_token(&self, workspace_id: &str) -> Result<Option<String>, String> {
        let map = self
            .entries
            .lock()
            .map_err(|_| "Smoke token store lock poisoned".to_string())?;
        Ok(map.get(workspace_id).cloned())
    }

    fn delete_token(&self, workspace_id: &str) -> Result<(), String> {
        let mut map = self
            .entries
            .lock()
            .map_err(|_| "Smoke token store lock poisoned".to_string())?;
        map.remove(workspace_id);
        Ok(())
    }

    fn backend_kind(&self) -> SecretStorageBackendKind {
        SecretStorageBackendKind::LocalFile
    }
}

async fn http_get_health_status(origin: &str) -> Result<(u16, String), String> {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};

    let parsed = Url::parse(origin).map_err(|e| format!("Invalid local origin '{origin}': {e}"))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| format!("Local origin missing host: '{origin}'"))?;
    let port = parsed
        .port()
        .ok_or_else(|| format!("Local origin missing port: '{origin}'"))?;
    let addr: SocketAddr = format!("{host}:{port}")
        .parse()
        .map_err(|e| format!("Invalid local socket address '{host}:{port}': {e}"))?;
    let host_header = format!("{host}:{port}");

    tokio::task::spawn_blocking(move || {
        let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(10))
            .map_err(|e| format!("Failed to connect to local web server at {addr}: {e}"))?;
        let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

        let req =
            format!("GET /api/health HTTP/1.1\r\nHost: {host_header}\r\nConnection: close\r\n\r\n");
        stream
            .write_all(req.as_bytes())
            .map_err(|e| format!("Failed to write /api/health request: {e}"))?;

        let mut buf = Vec::new();
        stream
            .read_to_end(&mut buf)
            .map_err(|e| format!("Failed to read /api/health response: {e}"))?;

        let raw = String::from_utf8_lossy(&buf);
        let status_line = raw.lines().next().unwrap_or("").trim().to_string();
        let status_code = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .ok_or_else(|| {
                format!("Malformed HTTP status line from /api/health: '{status_line}'")
            })?;
        let body = raw
            .split_once("\r\n\r\n")
            .map(|(_, b)| b.trim().to_string())
            .unwrap_or_default();
        Ok((status_code, body))
    })
    .await
    .map_err(|e| format!("Health check task failed: {e}"))?
}

async fn execute_smoke_check(state: &AppState) -> Result<Value, String> {
    let node_bin = state.sidecar.resolve_node_bin()?;
    if !cfg!(debug_assertions) && node_bin == "node" {
        return Err("Release smoke check resolved bare 'node' instead of bundled binary".to_string());
    }
    if !cfg!(debug_assertions) && !Path::new(&node_bin).is_file() {
        return Err(format!("Bundled Node binary does not exist at '{node_bin}'"));
    }

    let script_path = state.sidecar.script_path();
    if !script_path.is_file() {
        return Err(format!(
            "Bundled sidecar script missing at '{}'",
            script_path.display()
        ));
    }

    let local_web_root = state.sidecar.local_web_root();
    if !cfg!(debug_assertions) {
        let web_root = local_web_root.as_ref().ok_or_else(|| {
            format!(
                "Bundled local web root missing under resource_dir ({:?})",
                state.resource_dir
            )
        })?;
        let required_web_files = [
            web_root.join(".output").join("server").join("index.mjs"),
            web_root.join(".output-migrate").join("migrate.mjs"),
            web_root
                .join(".output-migrate")
                .join("migrations")
                .join("core")
                .join("meta")
                .join("_journal.json"),
        ];
        for file in required_web_files {
            if !file.is_file() {
                return Err(format!(
                    "Required bundled web asset missing: '{}'",
                    file.display()
                ));
            }
        }
    }

    let resolved_path = resolve_login_shell_path();
    let run_result: Result<(LocalModeStatus, u16, String), String> = async {
        let status = start_local_mode_inner(state, None).await?;
        let origin = status
            .local_origin
            .as_deref()
            .ok_or_else(|| "Smoke check start_local_mode_inner returned no local_origin".to_string())?;
        let (http_status, health_body) = http_get_health_status(origin).await?;
        if http_status != 200 {
            return Err(format!(
                "Expected HTTP 200 from {origin}/api/health, got {http_status} ({health_body})"
            ));
        }
        Ok((status, http_status, health_body))
    }
    .await;

    let stop_result = {
        let _local_guard = state.local_mode_lock.lock().await;
        stop_local_mode_inner::<tauri::Wry>(None, state).await
    };
    state.sidecar.shutdown().await;

    let (local_status, health_status, health_body) = run_result?;
    stop_result?;

    Ok(serde_json::json!({
        "ok": true,
        "nodeBin": node_bin,
        "sidecarScript": script_path.to_string_lossy(),
        "localWebRoot": local_web_root.map(|p| p.to_string_lossy().into_owned()),
        "dataDir": state.pg_supervisor.data_dir().to_string_lossy(),
        "resolvedPathEntries": resolved_path
            .as_deref()
            .map(|p| std::env::split_paths(p).count())
            .unwrap_or(0),
        "localStatus": local_status,
        "healthHttpStatus": health_status,
        "healthBody": health_body,
    }))
}

fn default_user_data_dir(home: Option<&str>, user_profile: Option<&str>) -> Option<PathBuf> {
    if let Some(h) = home.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(h).join(".owneverything").join("data"));
    }
    if let Some(p) = user_profile.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(p).join(".owneverything").join("data"));
    }
    None
}

fn resolve_smoke_data_dir_with_inputs(
    explicit_env: Option<&str>,
    home: Option<&str>,
    user_profile: Option<&str>,
) -> Result<(PathBuf, bool), String> {
    let default_user_dir = default_user_data_dir(home, user_profile);
    if let Some(raw) = explicit_env.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(raw);
        if let Some(ref user_dir) = default_user_dir {
            let same_raw = candidate == *user_dir;
            let same_canon = fs::canonicalize(&candidate)
                .ok()
                .zip(fs::canonicalize(user_dir).ok())
                .is_some_and(|(a, b)| a == b);
            if same_raw || same_canon {
                return Err(format!(
                    "Refusing to run OWNEVERYTHING_SMOKE_CHECK against default user data directory '{}'",
                    user_dir.display()
                ));
            }
        }
        return Ok((candidate, false));
    }

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let temp_smoke_dir =
        std::env::temp_dir().join(format!("oe-desktop-smoke-{}-{nanos}", std::process::id()));
    if let Some(ref user_dir) = default_user_dir
        && temp_smoke_dir == *user_dir
    {
        return Err("Smoke check temp directory collided with default user data directory".to_string());
    }
    fs::create_dir_all(&temp_smoke_dir)
        .map_err(|e| format!("Failed to create disposable smoke data directory: {e}"))?;
    Ok((temp_smoke_dir, true))
}

fn resolve_smoke_data_dir() -> Result<(PathBuf, bool), String> {
    let explicit = std::env::var("OWNEVERYTHING_DESKTOP_DATA_DIR").ok();
    let home = std::env::var("HOME").ok();
    let user_profile = std::env::var("USERPROFILE").ok();
    resolve_smoke_data_dir_with_inputs(
        explicit.as_deref(),
        home.as_deref(),
        user_profile.as_deref(),
    )
}

fn desktop_context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

pub fn run() {
    if std::env::var("OWNEVERYTHING_SMOKE_CHECK").as_deref() == Ok("1") {
        let (data_dir, cleanup_data_dir) = match resolve_smoke_data_dir() {
            Ok(res) => res,
            Err(err) => {
                eprintln!("OwnEverything Desktop smoke check failed: {err}");
                std::process::exit(1);
            }
        };
        let resource_dir = resolve_smoke_resource_dir();
        let sidecar_script = SidecarSupervisor::resolve_script_path(resource_dir.as_deref());
        let config_path = data_dir.join("smoke-paired-desktop.json");
        let sidecar = SidecarSupervisor::new_with_resources(
            sidecar_script,
            resource_dir.clone(),
            Arc::new(|_, _| {}),
        );
        let state = Arc::new(AppState {
            config: Mutex::new(DesktopConfig::default()),
            sync_states: Mutex::new(HashMap::new()),
            local_runtime: Mutex::new(LocalRuntimeState::default()),
            local_mode_lock: tokio::sync::Mutex::new(()),
            token_store: Arc::new(SmokeEphemeralTokenStore::default()),
            sidecar,
            pg_supervisor: PgSupervisor::new(data_dir.clone(), resource_dir.clone()),
            keep_awake: KeepAwakeManager::default(),
            instance_lock: Mutex::new(None),
            config_path,
            config_load_error: None,
            resource_dir,
            explicit_quit: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            migration_in_flight: AtomicBool::new(false),
            update_in_flight: AtomicBool::new(false),
            tray_available: AtomicBool::new(false),
            notification_cooldowns: Mutex::new(HashMap::new()),
            attention_count: AtomicUsize::new(0),
            tray_handles: Mutex::new(None),
            oauth_flow: Mutex::new(None),
            workspace_policies: Mutex::new(HashMap::new()),
            active_webview_sessions: Mutex::new(HashMap::new()),
            pending_handoffs: Mutex::new(HashMap::new()),
            active_handoff_verifiers: Arc::new(Mutex::new(HashMap::new())),
        });
        {
            let init_state = Arc::downgrade(&state);
            let smoke_data_dir = data_dir.clone();
            state.sidecar.set_init_context_provider(Arc::new(move || {
                if let Some(st) = init_state.upgrade()
                    && let Ok(cfg) = st.config.lock()
                {
                    return build_sidecar_init_context(
                        smoke_data_dir.clone(),
                        smoke_data_dir.clone(),
                        &cfg,
                        st.token_store.as_ref(),
                    );
                }
                SidecarInitContext {
                    app_data_dir: smoke_data_dir.clone(),
                    data_dir: smoke_data_dir.clone(),
                    ..Default::default()
                }
            }));
        }
        let outcome = tauri::async_runtime::block_on(execute_smoke_check(&state));
        if outcome.is_err() {
            tauri::async_runtime::block_on(shutdown_all_services(&state));
        }
        if cleanup_data_dir {
            let _ = fs::remove_dir_all(&data_dir);
        }
        match outcome {
            Ok(diag) => {
                println!("{diag}");
                std::process::exit(0);
            }
            Err(err) => {
                eprintln!("OwnEverything Desktop smoke check failed: {err}");
                std::process::exit(1);
            }
        }
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            if updater::is_updater_configured_from_config(app.config()) {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            let app_handle = app.handle().clone();
            let data_dir = resolve_data_dir();
            let config_dir = app
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| data_dir.clone());
            let config_path = config_dir.join("paired-desktop.json");
            let (mut initial_config, config_load_error) = match load_config_checked(&config_path) {
                Ok(Some(cfg)) => (cfg, None),
                Ok(None) => (DesktopConfig::default(), None),
                Err(err) => {
                    eprintln!("OwnEverything Desktop: {err}");
                    (DesktopConfig::default(), Some(err))
                }
            };
            let resource_dir = app.path().resource_dir().ok();
            let sidecar_script = SidecarSupervisor::resolve_script_path(resource_dir.as_deref());
            let app_data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| data_dir.clone());

            let instance_lock_path = resolve_instance_lock_path(&app_data_dir);
            let instance_lock_guard = match acquire_instance_lock(&instance_lock_path) {
                Ok(guard) => guard,
                Err(InstanceLockError::AlreadyRunning(path)) => {
                    eprintln!(
                        "OwnEverything Desktop is already running (lock held at '{}'); exiting duplicate launch.",
                        path.display()
                    );
                    std::process::exit(0);
                }
                Err(err) => {
                    return Err(Box::new(err));
                }
            };

            let token_store: Arc<dyn TokenStore> = if let Some(ref cfg_err) = config_load_error {
                Arc::new(UnavailableTokenStore::new(
                    SecretStorageBackendKind::OsKeychain,
                    SecretStorageState::RecoveryRequired,
                    format!(
                        "Desktop configuration could not be loaded safely; refusing to initialize or migrate secrets: {cfg_err}"
                    ),
                ))
            } else {
                let bootstrap = initialize_platform_token_store(
                    &app_data_dir,
                    initial_config.secret_storage_backend,
                    cfg!(any(debug_assertions, test)),
                );
                if bootstrap.should_persist_pin {
                    initial_config.secret_storage_backend = Some(bootstrap.resolved_backend);
                    match save_config(&config_path, &initial_config) {
                        Ok(()) => {
                            if let Some(ref source_path) =
                                bootstrap.pending_source_file_to_unlink_after_pin
                            {
                                finalize_file_vault_migration_cleanup(source_path);
                            }
                        }
                        Err(err) => {
                            eprintln!(
                                "OwnEverything Desktop: failed to persist secret storage backend pin (preserving any migrated source vault): {err}"
                            );
                        }
                    }
                }
                bootstrap.store
            };

            if config_load_error.is_none()
                && resolve_startup_local_installation_id(
                    &mut initial_config,
                    token_store.as_ref(),
                    &data_dir,
                    &app_data_dir,
                )
            {
                let _ = save_config(&config_path, &initial_config);
            }

            let state_slot: Arc<Mutex<Option<Arc<AppState>>>> = Arc::new(Mutex::new(None));
            let state_slot_cb = Arc::clone(&state_slot);
            let app_handle_cb = app_handle.clone();

            let sidecar = SidecarSupervisor::new_with_resources(
                sidecar_script,
                resource_dir.clone(),
                Arc::new(move |event, payload| {
                    if let Ok(guard) = state_slot_cb.lock()
                        && let Some(ref st) = *guard
                    {
                        handle_sidecar_event(&app_handle_cb, st, &event, payload);
                    }
                }),
            );
            sidecar.set_provider_overrides(initial_config.provider_overrides.clone());

            let state = Arc::new(AppState {
                config: Mutex::new(initial_config),
                sync_states: Mutex::new(HashMap::new()),
                local_runtime: Mutex::new(LocalRuntimeState::default()),
                local_mode_lock: tokio::sync::Mutex::new(()),
                token_store,
                sidecar,
                pg_supervisor: PgSupervisor::new(data_dir.clone(), resource_dir.clone()),
                keep_awake: KeepAwakeManager::default(),
                instance_lock: Mutex::new(Some(instance_lock_guard)),
                config_path,
                config_load_error,
                resource_dir,
                explicit_quit: AtomicBool::new(false),
                shutting_down: AtomicBool::new(false),
                migration_in_flight: AtomicBool::new(false),
                update_in_flight: AtomicBool::new(false),
                tray_available: AtomicBool::new(false),
                notification_cooldowns: Mutex::new(HashMap::new()),
                attention_count: AtomicUsize::new(0),
                tray_handles: Mutex::new(None),
                oauth_flow: Mutex::new(None),
                workspace_policies: Mutex::new(HashMap::new()),
                active_webview_sessions: Mutex::new(HashMap::new()),
                pending_handoffs: Mutex::new(HashMap::new()),
                active_handoff_verifiers: Arc::new(Mutex::new(HashMap::new())),
            });
            {
                let init_state = Arc::downgrade(&state);
                let init_app_data_dir = app_data_dir.clone();
                let init_data_dir = data_dir.clone();
                state.sidecar.set_init_context_provider(Arc::new(move || {
                    if let Some(st) = init_state.upgrade()
                        && let Ok(cfg) = st.config.lock()
                    {
                        return build_sidecar_init_context(
                            init_app_data_dir.clone(),
                            init_data_dir.clone(),
                            &cfg,
                            st.token_store.as_ref(),
                        );
                    }
                    SidecarInitContext {
                        app_data_dir: init_app_data_dir.clone(),
                        data_dir: init_data_dir.clone(),
                        ..Default::default()
                    }
                }));

                let turns_state = Arc::downgrade(&state);
                let turns_app = app_handle.clone();
                state.sidecar.set_active_turns_callback(Arc::new(move |count| {
                    if let Some(st) = turns_state.upgrade() {
                        handle_active_turns_update(&turns_app, &st, count);
                    }
                }));
            }
            *state_slot.lock().expect("state slot") = Some(Arc::clone(&state));
            app.manage(Arc::clone(&state));

            let notif_app = app_handle.clone();
            let notif_state = Arc::downgrade(&state);
            let _ = app.notification().on_action(move |action_event| {
                if notif_state
                    .upgrade()
                    .is_some_and(|st| st.shutting_down.load(Ordering::SeqCst))
                {
                    return;
                }
                restore_main_window(&notif_app);
                let extra = action_event.notification().map(|n| n.extra());
                let workspace_id = extra
                    .and_then(|map| map.get("workspaceId"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty());
                let thread_id = extra
                    .and_then(|map| map.get("threadId"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty());
                let view = extra
                    .and_then(|map| map.get("view"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("threads");
                let _ = notif_app.emit_to(
                    "main",
                    "desktop://notification-clicked",
                    serde_json::json!({
                        "workspaceId": workspace_id,
                        "threadId": thread_id,
                        "view": view,
                    }),
                );
            });

            if let Some(handles) = setup_tray_icon(&app_handle, Arc::clone(&state)) {
                if let Ok(mut guard) = state.tray_handles.lock() {
                    *guard = Some(handles);
                }
                state.tray_available.store(true, Ordering::SeqCst);
                refresh_tray_status(&state);
            }

            if let Ok(app_menu) = build_app_menu(&app_handle) {
                let _ = app.set_menu(app_menu);
                let menu_state = Arc::downgrade(&state);
                app.on_menu_event(move |app_handle, event| {
                    if menu_state
                        .upgrade()
                        .is_some_and(|st| st.shutting_down.load(Ordering::SeqCst))
                    {
                        return;
                    }
                    if event.id().as_ref() == "reload_workspace" {
                        let _ = app_handle.emit_to(
                            "main",
                            "desktop://reload-workspace",
                            serde_json::json!({}),
                        );
                    }
                });
            }

            let boot_state = Arc::clone(&state);
            tauri::async_runtime::spawn(async move {
                if boot_state.shutting_down.load(Ordering::SeqCst) {
                    return;
                }
                let has_workspaces = boot_state
                    .config
                    .lock()
                    .map(|c| !c.workspaces.is_empty())
                    .unwrap_or(false);
                if has_workspaces {
                    let _ = sync_sidecar(&boot_state).await;
                }
            });

            let wake_state = Arc::downgrade(&state);
            tauri::async_runtime::spawn(async move {
                let mut prev_instant = Instant::now();
                let mut prev_sys = SystemTime::now();
                loop {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    let Some(st) = wake_state.upgrade() else {
                        break;
                    };
                    if st.shutting_down.load(Ordering::SeqCst) {
                        break;
                    }
                    let now_instant = Instant::now();
                    let now_sys = SystemTime::now();
                    let jumped = detect_wall_clock_wake_jump(
                        prev_instant,
                        prev_sys,
                        now_instant,
                        now_sys,
                        Duration::from_secs(15),
                    );
                    prev_instant = now_instant;
                    prev_sys = now_sys;
                    if jumped.is_some()
                        && !st.shutting_down.load(Ordering::SeqCst)
                        && st.sidecar.is_running().await
                    {
                        let _ = st
                            .sidecar
                            .send_command("system_wake", serde_json::json!({}))
                            .await;
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main"
                && let Some(state) = window.app_handle().try_state::<Arc<AppState>>()
            {
                match event {
                    tauri::WindowEvent::Focused(true) => {
                        clear_thread_notification_cooldowns(&state.notification_cooldowns, None);
                    }
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        let explicit_quit = state.explicit_quit.load(Ordering::SeqCst);
                        let tray_available = state.tray_available.load(Ordering::SeqCst);
                        let active_turns = state.sidecar.active_turns();
                        let (keep_running_in_tray, has_paired_workspaces) = state
                            .config
                            .lock()
                            .map(|c| (c.keep_running_in_tray, !c.workspaces.is_empty()))
                            .unwrap_or((true, false));
                        if evaluate_desktop_run_event_policy(
                            DesktopRunEventKind::WindowClose,
                            is_local_mode_active(&state),
                            active_turns,
                            keep_running_in_tray,
                            has_paired_workspaces,
                            explicit_quit,
                            tray_available,
                        ) == DesktopLifecycleAction::HideMainWindowAndKeepLocalAlive
                        {
                            api.prevent_close();
                            let _ = window.hide();
                        }
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            desktop_list_workspaces,
            desktop_pair_workspace,
            desktop_unpair_workspace,
            desktop_open_workspace_window,
            desktop_set_inline_workspace_view,
            desktop_reload_inline_workspace_view,
            desktop_start_oauth_pairing,
            desktop_cancel_oauth_pairing,
            desktop_get_local_mode_status,
            desktop_start_local_mode,
            desktop_stop_local_mode,
            desktop_open_local_workspace_window,
            desktop_migrate_local_to_cloud,
            desktop_list_granted_folders,
            desktop_list_scoped_granted_folders,
            desktop_add_granted_folder,
            desktop_prepare_clone_folder,
            desktop_remove_granted_folder,
            desktop_probe_clis,
            desktop_list_approvals,
            desktop_resolve_approval,
            desktop_list_automations,
            desktop_list_runs,
            desktop_set_provider_overrides,
            desktop_open_external_url,
            desktop_thread_rpc,
            desktop_get_notification_prefs,
            desktop_set_notification_prefs,
            desktop_set_attention_badge,
            desktop_list_byok_credentials,
            desktop_set_byok_credential,
            desktop_delete_byok_credential,
            desktop_import_legacy_keychain_secrets,
            desktop_reset_secret_storage_recovery,
            desktop_check_for_update,
            desktop_install_update,
        ])
        .build(desktop_context())
        .expect("error while building OwnEverything Desktop");

    app.run(|app_handle, event| {
        if !matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            return;
        }
        let Some(state) = app_handle.try_state::<Arc<AppState>>() else {
            return;
        };
        let local_active = is_local_mode_active(&state);
        let active_turns = state.sidecar.active_turns();
        let explicit_quit = state.explicit_quit.load(Ordering::SeqCst);
        let tray_available = state.tray_available.load(Ordering::SeqCst);
        let (keep_running_in_tray, has_paired_workspaces) = state
            .config
            .lock()
            .map(|c| (c.keep_running_in_tray, !c.workspaces.is_empty()))
            .unwrap_or((true, false));

        match event {
            RunEvent::ExitRequested { api, .. } => {
                if evaluate_desktop_run_event_policy(
                    DesktopRunEventKind::ExitRequested,
                    local_active,
                    active_turns,
                    keep_running_in_tray,
                    has_paired_workspaces,
                    explicit_quit,
                    tray_available,
                ) == DesktopLifecycleAction::HideMainWindowAndKeepLocalAlive
                {
                    api.prevent_exit();
                    if let Some(win) = app_handle.get_window("main") {
                        let _ = win.hide();
                    }
                }
            }
            RunEvent::Exit
                if evaluate_desktop_run_event_policy(
                    DesktopRunEventKind::Exit,
                    local_active,
                    active_turns,
                    keep_running_in_tray,
                    has_paired_workspaces,
                    explicit_quit,
                    tray_available,
                ) == DesktopLifecycleAction::ShutdownLocalAndSidecar =>
            {
                state.shutting_down.store(true, Ordering::SeqCst);
                state.pg_supervisor.begin_shutdown();
                state.sidecar.begin_shutdown();
                let st = Arc::clone(&state);
                tauri::async_runtime::block_on(shutdown_all_services(&st));
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        AppState, DesktopConfig, InstanceLockError, KeepAwakeManager, LocalRuntimeState,
        MigrateLocalToCloudInput, MigrateLocalToCloudResult, NotificationKind, NotificationPrefs,
        PairWorkspaceInput, PairedWorkspaceRecord, acquire_instance_lock, build_local_mode_status,
        build_sidecar_init_context, build_workspace_summaries, collect_local_credentials_payload,
        collect_sidecar_payloads, detect_wall_clock_wake_jump, evaluate_desktop_run_event_policy,
        format_tray_status_label, format_approval_notification, format_byok_key_hint,
        persist_bootstrapped_local_credentials,
        reset_local_runtime_on_sidecar_stop, resolve_instance_lock_path, sanitize_notification_body,
        should_dispatch_os_notification, validate_granted_folder_path,
    };
    use crate::keychain::{
        ensure_local_secrets, set_paired_workspace_token, test_support::InMemoryTokenStore,
    };
    use crate::pg_supervisor::{DesktopLifecycleAction, DesktopRunEventKind, PgSupervisor};
    use crate::sidecar::SidecarSupervisor;
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant, SystemTime};

    #[test]
    fn workspace_summary_never_exposes_raw_keychain_token() {
        let store = InMemoryTokenStore::default();
        set_paired_workspace_token(&store, "ws-a", "oe_user_super_secret_token").unwrap();

        let cfg = DesktopConfig {
            workspaces: vec![
                PairedWorkspaceRecord {
                    id: "ws-a".to_string(),
                    name: "Alpha".to_string(),
                    base_url: "https://workspace.example.com".to_string(),
                    console_origin: None,
                    oidc_origin: None,
                    session_id: None,
                },
                PairedWorkspaceRecord {
                    id: "ws-b".to_string(),
                    name: "Beta".to_string(),
                    base_url: "https://beta.example.com".to_string(),
                    console_origin: None,
                    oidc_origin: None,
                    session_id: None,
                },
            ],
            granted_folders: vec!["/tmp".to_string()],
            provider_overrides: HashMap::new(),
            ..DesktopConfig::default()
        };

        let summaries = build_workspace_summaries(&cfg, &HashMap::new(), &store);
        let serialized = serde_json::to_string(&summaries).unwrap();
        assert!(!serialized.contains("oe_user_super_secret_token"));
        assert!(summaries[0].has_token);
        assert!(!summaries[1].has_token);

        let (sidecar_ws, sidecar_legacy_grants, sidecar_scoped_grants) =
            collect_sidecar_payloads(&cfg, &store);
        assert_eq!(sidecar_ws.len(), 1);
        assert_eq!(sidecar_ws[0].token, "oe_user_super_secret_token");
        assert_eq!(sidecar_legacy_grants, vec!["/tmp".to_string()]);
        assert!(sidecar_scoped_grants.is_empty());
    }

    #[test]
    fn local_mode_status_and_migration_result_never_expose_keychain_secrets() {
        let store = Arc::new(InMemoryTokenStore::default());
        let secrets = ensure_local_secrets(store.as_ref()).unwrap();
        let temp_data = std::env::temp_dir().join(format!("oe-lib-status-{}", std::process::id()));

        let state = AppState {
            config: Mutex::new(DesktopConfig::default()),
            sync_states: Mutex::new(HashMap::new()),
            local_runtime: Mutex::new(LocalRuntimeState {
                node_running: true,
                local_origin: Some("http://127.0.0.1:4321".to_string()),
                mcp_url: Some("http://127.0.0.1:4321/api/mcp".to_string()),
                external_database_url: None,
                session_id: None,
            }),
            local_mode_lock: tokio::sync::Mutex::new(()),
            token_store: store,
            sidecar: SidecarSupervisor::new(PathBuf::from("sidecar/index.ts"), Arc::new(|_, _| {})),
            pg_supervisor: PgSupervisor::new(temp_data, None),
            keep_awake: KeepAwakeManager::default(),
            instance_lock: Mutex::new(None),
            config_path: PathBuf::from("paired-desktop.json"),
            config_load_error: None,
            resource_dir: None,
            explicit_quit: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            migration_in_flight: AtomicBool::new(false),
            update_in_flight: AtomicBool::new(false),
            tray_available: AtomicBool::new(true),
            notification_cooldowns: Mutex::new(HashMap::new()),
            attention_count: AtomicUsize::new(0),
            tray_handles: Mutex::new(None),
            oauth_flow: Mutex::new(None),
            workspace_policies: Mutex::new(HashMap::new()),
            active_webview_sessions: Mutex::new(HashMap::new()),
            pending_handoffs: Mutex::new(HashMap::new()),
            active_handoff_verifiers: Arc::new(Mutex::new(HashMap::new())),
        };

        let status = build_local_mode_status(&state);
        assert_eq!(status.mode, "local");
        assert!(status.has_local_keys);
        assert!(status.node_running);
        assert_eq!(
            status.mcp_url.as_deref(),
            Some("http://127.0.0.1:4321/api/mcp")
        );

        let serialized = serde_json::to_string(&status).unwrap();
        assert!(!serialized.contains(secrets.pg_password.expose()));
        assert!(!serialized.contains(secrets.auth_secret.expose()));
        assert!(!serialized.contains(secrets.agent_encryption_key.expose()));

        let migrate_input = MigrateLocalToCloudInput {
            cloud_api_url: "https://cloud.example.com".to_string(),
            workspace_id: "ws_123".to_string(),
            cloud_auth_token: "cloud_secret_tok".to_string(),
            owner_email: "owner@example.com".to_string(),
            owner_password: "owner-secret-password".to_string(),
            workspace_name: None,
        };
        let dbg = format!("{migrate_input:?}");
        assert!(!dbg.contains("cloud_secret_tok"));
        assert!(!dbg.contains("owner-secret-password"));
        assert!(dbg.contains("[REDACTED]"));

        let res = MigrateLocalToCloudResult {
            ok: true,
            pairing_required: false,
            workspace_id: "ws_123".to_string(),
            workspace_url: "https://ws-123.example.com".to_string(),
            organization_id: "org_123".to_string(),
        };
        let res_json = serde_json::to_string(&res).unwrap();
        assert!(!res_json.contains("personalToken"));
    }

    fn create_test_app_state(temp_root: &std::path::Path) -> Arc<AppState> {
        let store = Arc::new(InMemoryTokenStore::default());
        Arc::new(AppState {
            config: Mutex::new(DesktopConfig::default()),
            sync_states: Mutex::new(HashMap::new()),
            local_runtime: Mutex::new(LocalRuntimeState::default()),
            local_mode_lock: tokio::sync::Mutex::new(()),
            token_store: store,
            sidecar: SidecarSupervisor::new(PathBuf::from("sidecar/index.ts"), Arc::new(|_, _| {})),
            pg_supervisor: PgSupervisor::new(temp_root.join("data"), None),
            keep_awake: KeepAwakeManager::default(),
            instance_lock: Mutex::new(None),
            config_path: temp_root.join("paired-desktop.json"),
            config_load_error: None,
            resource_dir: None,
            explicit_quit: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            migration_in_flight: AtomicBool::new(false),
            update_in_flight: AtomicBool::new(false),
            tray_available: AtomicBool::new(false),
            notification_cooldowns: Mutex::new(HashMap::new()),
            attention_count: AtomicUsize::new(0),
            tray_handles: Mutex::new(None),
            oauth_flow: Mutex::new(None),
            workspace_policies: Mutex::new(HashMap::new()),
            active_webview_sessions: Mutex::new(HashMap::new()),
            pending_handoffs: Mutex::new(HashMap::new()),
            active_handoff_verifiers: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    #[test]
    fn imported_destination_survives_restart_until_that_workspace_is_paired() {
        let root =
            std::env::temp_dir().join(format!("oe-resume-{}", super::generate_flow_id().unwrap()));
        std::fs::create_dir_all(&root).unwrap();
        let state = create_test_app_state(&root);
        let workspace_url = "https://example.workspace.test";
        super::remember_cloud_upload(&state, workspace_url).unwrap();
        let mut cfg = super::load_config(&state.config_path);
        assert!(cfg.pending_cloud_pairing.is_none());
        assert_eq!(
            cfg.unconfirmed_cloud_import_url.as_deref(),
            Some(workspace_url)
        );
        super::finish_cloud_pairing(&state, &mut cfg, workspace_url).unwrap();
        assert!(
            super::load_config(&state.config_path)
                .unconfirmed_cloud_import_url
                .is_none()
        );
        cfg.pending_cloud_pairing = Some(super::MigrateLocalToCloudResult {
            ok: true,
            pairing_required: true,
            workspace_url: workspace_url.into(),
            workspace_id: "example".into(),
            organization_id: "org_1".into(),
        });
        super::save_state_config(&state, &cfg).unwrap();
        let mut cfg = super::load_config(&state.config_path);
        super::finish_cloud_pairing(&state, &mut cfg, "https://other.workspace.test").unwrap();
        let mut cfg = super::load_config(&state.config_path);
        let saved = cfg.pending_cloud_pairing.as_ref().unwrap();
        assert!(saved.pairing_required);
        assert_eq!(saved.workspace_url, workspace_url);
        assert_eq!(
            serde_json::to_value(saved)
                .unwrap()
                .as_object()
                .unwrap()
                .len(),
            5
        );
        super::finish_cloud_pairing(&state, &mut cfg, workspace_url).unwrap();
        assert!(
            super::load_config_checked(&state.config_path)
                .unwrap()
                .unwrap()
                .pending_cloud_pairing
                .is_none()
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    fn build_mock_cockpit_app(
        state: Arc<AppState>,
    ) -> tauri::App<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![
                super::desktop_list_workspaces,
                super::desktop_pair_workspace,
                super::desktop_unpair_workspace,
                super::desktop_open_workspace_window,
                super::desktop_set_inline_workspace_view,
                super::desktop_reload_inline_workspace_view,
                super::desktop_start_oauth_pairing,
                super::desktop_cancel_oauth_pairing,
                super::desktop_get_local_mode_status,
                super::desktop_start_local_mode,
                super::desktop_stop_local_mode,
                super::desktop_open_local_workspace_window,
                super::desktop_migrate_local_to_cloud,
                super::desktop_list_granted_folders,
                super::desktop_list_scoped_granted_folders,
                super::desktop_add_granted_folder,
                super::desktop_prepare_clone_folder,
                super::desktop_remove_granted_folder,
                super::desktop_probe_clis,
                super::desktop_list_approvals,
                super::desktop_resolve_approval,
                super::desktop_list_automations,
                super::desktop_list_runs,
                super::desktop_set_provider_overrides,
                super::desktop_open_external_url,
                super::desktop_thread_rpc,
                super::desktop_get_notification_prefs,
                super::desktop_set_notification_prefs,
                super::desktop_set_attention_badge,
                super::desktop_list_byok_credentials,
                super::desktop_set_byok_credential,
                super::desktop_delete_byok_credential,
                super::desktop_import_legacy_keychain_secrets,
                super::desktop_reset_secret_storage_recovery,
                super::desktop_check_for_update,
                super::desktop_install_update,
            ])
            .build(super::desktop_context())
            .expect("mock tauri app builds cleanly")
    }

    #[test]
    fn mock_tauri_builder_enforces_main_only_ipc_and_rejects_remote_webviews() {
        let temp_root = std::env::temp_dir().join(format!(
            "oe-lib-ipc-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_root).unwrap();

        use tauri::Manager;

        struct TestWebview(tauri::Webview<tauri::test::MockRuntime>);
        impl AsRef<tauri::Webview<tauri::test::MockRuntime>> for TestWebview {
            fn as_ref(&self) -> &tauri::Webview<tauri::test::MockRuntime> {
                &self.0
            }
        }

        let state = create_test_app_state(&temp_root);
        let app = build_mock_cockpit_app(Arc::clone(&state));

        let main_window = tauri::window::WindowBuilder::new(&app, "main")
            .inner_size(1220.0, 820.0)
            .build()
            .expect("main mock window");

        let main_wv = TestWebview(
            main_window
                .add_child(
                    tauri::webview::WebviewBuilder::new(
                        "main",
                        tauri::WebviewUrl::App("index.html".into()),
                    )
                    .use_https_scheme(true),
                    tauri::LogicalPosition::new(0.0, 0.0),
                    tauri::LogicalSize::new(1220.0, 820.0),
                )
                .expect("main mock webview"),
        );

        let remote_wv = TestWebview(
            main_window
                .add_child(
                    tauri::webview::WebviewBuilder::new(
                        "workspace-test",
                        tauri::WebviewUrl::External("https://workspace.example.com".parse().unwrap()),
                    ),
                    tauri::LogicalPosition::new(48.0, 0.0),
                    tauri::LogicalSize::new(1172.0, 820.0),
                )
                .expect("remote mock child webview"),
        );

        let local_ws_wv = TestWebview(
            main_window
                .add_child(
                    tauri::webview::WebviewBuilder::new(
                        "workspace-local",
                        tauri::WebviewUrl::External("http://127.0.0.1:3000".parse().unwrap()),
                    ),
                    tauri::LogicalPosition::new(48.0, 0.0),
                    tauri::LogicalSize::new(1172.0, 820.0),
                )
                .expect("local workspace mock child webview"),
        );

        let oauth_ws_wv = TestWebview(
            main_window
                .add_child(
                    tauri::webview::WebviewBuilder::new(
                        "workspace-oauth-1",
                        tauri::WebviewUrl::External(
                            "https://workspace.example.com/api/mcp/oauth/authorize"
                                .parse()
                                .unwrap(),
                        ),
                    ),
                    tauri::LogicalPosition::new(48.0, 44.0),
                    tauri::LogicalSize::new(1172.0, 776.0),
                )
                .expect("oauth workspace mock child webview"),
        );

        assert!(
            app.get_webview_window("main").is_none(),
            "multi-webview main window must not be treated as a single WebviewWindow"
        );
        assert!(app.get_window("main").is_some());
        assert!(app.get_webview("main").is_some());

        let local_ipc_url: url::Url = if cfg!(any(windows, target_os = "android")) {
            "https://tauri.localhost"
        } else {
            "tauri://localhost"
        }
        .parse()
        .unwrap();
        let http_tauri_ipc_url: url::Url = "http://tauri.localhost".parse().unwrap();
        let https_local_ipc_url: url::Url = "https://tauri.localhost".parse().unwrap();
        let remote_ipc_url: url::Url = "https://workspace.example.com".parse().unwrap();
        let local_ws_ipc_url: url::Url = "http://127.0.0.1:3000".parse().unwrap();

        // 1. "main" WebView can invoke desktop_list_workspaces at the platform local origin,
        // and rejects plain http://tauri.localhost
        let ok_res = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_list_workspaces".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::default(),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(
            ok_res.is_ok(),
            "main webview should invoke desktop_list_workspaces at {local_ipc_url}: {ok_res:?}"
        );
        let http_rejected = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_list_workspaces".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: http_tauri_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::default(),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(
            http_rejected.is_err(),
            "http://tauri.localhost must be rejected on main webview"
        );

        // 2. "main" WebView can persist validated provider overrides (canonicalized) and rejects relative/invalid ones
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let bin_path = temp_root.join("codex-bin");
            std::fs::write(&bin_path, "#!/bin/sh\nexit 0\n").unwrap();
            std::fs::set_permissions(&bin_path, std::fs::Permissions::from_mode(0o755)).unwrap();

            let set_res = tauri::test::get_ipc_response(
                &main_wv,
                tauri::webview::InvokeRequest {
                    cmd: "desktop_set_provider_overrides".into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: local_ipc_url.clone(),
                    body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                        "overrides": {
                            "codex": bin_path.to_string_lossy()
                        }
                    })),
                    headers: Default::default(),
                    invoke_key: tauri::test::INVOKE_KEY.to_string(),
                },
            );
            assert!(set_res.is_ok(), "main webview should set valid provider override: {set_res:?}");

            let canonical_bin = std::fs::canonicalize(&bin_path).unwrap();
            let saved = super::load_config(&state.config_path);
            assert_eq!(
                saved.provider_overrides.get("codex").map(String::as_str),
                Some(canonical_bin.to_string_lossy().as_ref())
            );

            let rel_res = tauri::test::get_ipc_response(
                &main_wv,
                tauri::webview::InvokeRequest {
                    cmd: "desktop_set_provider_overrides".into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: local_ipc_url.clone(),
                    body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                        "overrides": {
                            "codex": "./codex-bin"
                        }
                    })),
                    headers: Default::default(),
                    invoke_key: tauri::test::INVOKE_KEY.to_string(),
                },
            );
            assert!(rel_res.is_err(), "relative override path must be rejected");
        }

        // 3. "main" WebView rejects non-https URLs on desktop_open_external_url
        let bad_url_res = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_open_external_url".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "url": "file:///etc/passwd"
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(bad_url_res.is_err(), "non-https URL must be rejected");

        // 3b. "main" WebView rejects disallowed method on desktop_thread_rpc
        let bad_rpc_res = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_thread_rpc".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "method": "shutdown",
                    "params": {}
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(bad_rpc_res.is_err(), "disallowed thread RPC method must be rejected");

        // 3c. "main" WebView can read/update notification prefs and set attention badge
        let get_prefs_res = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_get_notification_prefs".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::default(),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(
            get_prefs_res.is_ok(),
            "main webview should read notification prefs: {get_prefs_res:?}"
        );

        let set_prefs_res = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_set_notification_prefs".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "prefs": {
                        "enabled": true,
                        "notifyOnCompletion": false,
                        "notifyOnFailure": true,
                        "notifyWhenFocused": false
                    },
                    "keepRunningInTray": false
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(
            set_prefs_res.is_ok(),
            "main webview should update notification prefs: {set_prefs_res:?}"
        );
        let saved_prefs = super::load_config(&state.config_path);
        assert!(!saved_prefs.notifications.notify_on_completion);
        assert!(!saved_prefs.keep_running_in_tray);

        let badge_res = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_set_attention_badge".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({ "count": 4 })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(
            badge_res.is_ok(),
            "main webview should set attention badge: {badge_res:?}"
        );
        assert_eq!(
            state
                .attention_count
                .load(std::sync::atomic::Ordering::SeqCst),
            4
        );

        // 3d. "main" WebView can manage BYOK credentials and only masked hints are returned
        let set_byok_res = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_set_byok_credential".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "providerId": "anthropic",
                    "apiKey": "sk-ant-api03-1234567890abcdef4f9a"
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .expect("main webview should store BYOK credential");
        let set_byok_val = set_byok_res.deserialize::<serde_json::Value>().unwrap();
        let set_byok_str = serde_json::to_string(&set_byok_val).unwrap();
        assert!(!set_byok_str.contains("1234567890abcdef"));
        assert!(set_byok_str.contains("sk-ant-…4f9a"));

        let list_byok_res = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_list_byok_credentials".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::default(),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .expect("main webview should list BYOK credentials");
        let list_byok_val = list_byok_res.deserialize::<serde_json::Value>().unwrap();
        let list_byok_str = serde_json::to_string(&list_byok_val).unwrap();
        assert!(!list_byok_str.contains("1234567890abcdef"));
        assert!(list_byok_str.contains("sk-ant-…4f9a"));

        let bad_byok_provider = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_set_byok_credential".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "providerId": "anthropic-2",
                    "apiKey": "sk-ant-api03-1234567890abcdef4f9a"
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(bad_byok_provider.is_err());

        let del_byok_res = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_delete_byok_credential".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "providerId": "anthropic"
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(
            del_byok_res.is_ok(),
            "main webview should delete BYOK credential: {del_byok_res:?}"
        );

        // 3e. "main" WebView can invoke desktop_set_inline_workspace_view & desktop_cancel_oauth_pairing
        // even though main has child webviews attached (requiring Webview<R>, not WebviewWindow<R>).
        let hide_inline_res = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_set_inline_workspace_view".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "input": { "visible": false }
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(
            hide_inline_res.is_ok(),
            "main webview should invoke desktop_set_inline_workspace_view: {hide_inline_res:?}"
        );

        let reload_inline_res = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_reload_inline_workspace_view".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "workspaceId": "ws-1"
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(
            reload_inline_res.is_ok(),
            "main webview should invoke desktop_reload_inline_workspace_view: {reload_inline_res:?}"
        );

        let cancel_oauth_res = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_cancel_oauth_pairing".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({})),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(
            cancel_oauth_res.is_ok(),
            "main webview should invoke desktop_cancel_oauth_pairing: {cancel_oauth_res:?}"
        );

        // 4. ALL REGISTERED_COMMANDS are REJECTED from "workspace-test", "workspace-local", and "workspace-oauth-1"
        let sample_bodies: HashMap<&str, tauri::ipc::InvokeBody> = HashMap::from([
            ("desktop_list_workspaces", tauri::ipc::InvokeBody::default()),
            (
                "desktop_pair_workspace",
                tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "input": { "name": "Evil", "baseUrl": "https://evil.example.com", "token": "tok" }
                })),
            ),
            (
                "desktop_unpair_workspace",
                tauri::ipc::InvokeBody::Json(serde_json::json!({ "workspaceId": "ws-1" })),
            ),
            (
                "desktop_open_workspace_window",
                tauri::ipc::InvokeBody::Json(serde_json::json!({ "workspaceId": "ws-1" })),
            ),
            (
                "desktop_set_inline_workspace_view",
                tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "input": { "visible": false }
                })),
            ),
            (
                "desktop_reload_inline_workspace_view",
                tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "workspaceId": "ws-1"
                })),
            ),
            (
                "desktop_start_oauth_pairing",
                tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "input": {
                        "baseUrl": "https://evil.example.com",
                        "bounds": { "x": 48.0, "y": 44.0, "width": 900.0, "height": 600.0 }
                    }
                })),
            ),
            (
                "desktop_cancel_oauth_pairing",
                tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            ),
            ("desktop_get_local_mode_status", tauri::ipc::InvokeBody::default()),
            ("desktop_start_local_mode", tauri::ipc::InvokeBody::Json(serde_json::json!({}))),
            ("desktop_stop_local_mode", tauri::ipc::InvokeBody::default()),
            ("desktop_open_local_workspace_window", tauri::ipc::InvokeBody::default()),
            (
                "desktop_migrate_local_to_cloud",
                tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "input": {
                        "cloudApiUrl": "https://cloud.example.com",
                        "workspaceId": "ws-1",
                        "cloudAuthToken": "tok",
                        "ownerEmail": "a@example.com",
                        "ownerPassword": "secret"
                    }
                })),
            ),
            ("desktop_list_granted_folders", tauri::ipc::InvokeBody::default()),
            ("desktop_list_scoped_granted_folders", tauri::ipc::InvokeBody::default()),
            (
                "desktop_add_granted_folder",
                tauri::ipc::InvokeBody::Json(serde_json::json!({ "path": "/tmp" })),
            ),
            (
                "desktop_prepare_clone_folder",
                tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "parentDir": "/tmp",
                    "repoName": "demo-repo"
                })),
            ),
            (
                "desktop_remove_granted_folder",
                tauri::ipc::InvokeBody::Json(serde_json::json!({ "path": "/tmp" })),
            ),
            ("desktop_probe_clis", tauri::ipc::InvokeBody::default()),
            ("desktop_list_approvals", tauri::ipc::InvokeBody::Json(serde_json::json!({}))),
            (
                "desktop_resolve_approval",
                tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "input": { "workspaceId": "ws-1", "approvalId": "apr-1", "decision": "approve" }
                })),
            ),
            ("desktop_list_automations", tauri::ipc::InvokeBody::Json(serde_json::json!({}))),
            ("desktop_list_runs", tauri::ipc::InvokeBody::Json(serde_json::json!({}))),
            (
                "desktop_set_provider_overrides",
                tauri::ipc::InvokeBody::Json(serde_json::json!({ "overrides": {} })),
            ),
            (
                "desktop_open_external_url",
                tauri::ipc::InvokeBody::Json(serde_json::json!({ "url": "https://example.com" })),
            ),
            (
                "desktop_thread_rpc",
                tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "method": "thread.list",
                    "params": {}
                })),
            ),
            (
                "desktop_get_notification_prefs",
                tauri::ipc::InvokeBody::default(),
            ),
            (
                "desktop_set_notification_prefs",
                tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "prefs": {
                        "enabled": true,
                        "notifyOnCompletion": true,
                        "notifyOnFailure": true,
                        "notifyWhenFocused": false
                    }
                })),
            ),
            (
                "desktop_set_attention_badge",
                tauri::ipc::InvokeBody::Json(serde_json::json!({ "count": 1 })),
            ),
            (
                "desktop_list_byok_credentials",
                tauri::ipc::InvokeBody::default(),
            ),
            (
                "desktop_set_byok_credential",
                tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "providerId": "openai",
                    "apiKey": "sk-proj-evil-12345678"
                })),
            ),
            (
                "desktop_delete_byok_credential",
                tauri::ipc::InvokeBody::Json(serde_json::json!({ "providerId": "openai" })),
            ),
            (
                "desktop_import_legacy_keychain_secrets",
                tauri::ipc::InvokeBody::default(),
            ),
            (
                "desktop_reset_secret_storage_recovery",
                tauri::ipc::InvokeBody::Json(serde_json::json!({ "confirm": true })),
            ),
            (
                "desktop_check_for_update",
                tauri::ipc::InvokeBody::default(),
            ),
            (
                "desktop_install_update",
                tauri::ipc::InvokeBody::default(),
            ),
        ]);
        assert_eq!(
            sample_bodies.len(),
            crate::ipc_policy::REGISTERED_COMMANDS.len()
        );

        for cmd in crate::ipc_policy::REGISTERED_COMMANDS {
            let body = sample_bodies
                .get(cmd)
                .expect("every registered command must have a negative test payload");
            for (wv_name, wv, origin_url) in [
                ("workspace-test", &remote_wv, &remote_ipc_url),
                ("workspace-local", &local_ws_wv, &local_ws_ipc_url),
                ("workspace-oauth-1", &oauth_ws_wv, &remote_ipc_url),
            ] {
                for request_url in [origin_url, &local_ipc_url, &https_local_ipc_url] {
                    let res = tauri::test::get_ipc_response(
                        wv,
                        tauri::webview::InvokeRequest {
                            cmd: (*cmd).into(),
                            callback: tauri::ipc::CallbackFn(0),
                            error: tauri::ipc::CallbackFn(1),
                            url: request_url.clone(),
                            body: body.clone(),
                            headers: Default::default(),
                            invoke_key: tauri::test::INVOKE_KEY.to_string(),
                        },
                    );
                    assert!(
                        res.is_err(),
                        "{wv_name} must be rejected for {cmd} at {request_url}"
                    );
                }
            }
        }

        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn resolve_smoke_data_dir_never_returns_default_user_data_dir() {
        let fake_home = std::env::temp_dir().join(format!(
            "oe-smoke-home-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let default_user_dir = fake_home.join(".owneverything").join("data");
        std::fs::create_dir_all(&default_user_dir).unwrap();
        let home_str = fake_home.to_string_lossy().into_owned();

        // 1. Unset or blank OWNEVERYTHING_DESKTOP_DATA_DIR creates a disposable temp dir, never default_user_dir
        let (temp_dir_1, cleanup_1) =
            super::resolve_smoke_data_dir_with_inputs(None, Some(&home_str), None).unwrap();
        assert!(cleanup_1);
        assert!(temp_dir_1.is_dir());
        assert_ne!(temp_dir_1, default_user_dir);
        let _ = std::fs::remove_dir_all(&temp_dir_1);

        let (temp_dir_2, cleanup_2) =
            super::resolve_smoke_data_dir_with_inputs(Some("   "), Some(&home_str), None).unwrap();
        assert!(cleanup_2);
        assert_ne!(temp_dir_2, default_user_dir);
        let _ = std::fs::remove_dir_all(&temp_dir_2);

        // 2. Explicitly pointing at default_user_dir is rejected
        let default_str = default_user_dir.to_string_lossy().into_owned();
        let err = super::resolve_smoke_data_dir_with_inputs(
            Some(&default_str),
            Some(&home_str),
            None,
        )
        .unwrap_err();
        assert!(err.contains("Refusing to run OWNEVERYTHING_SMOKE_CHECK"));

        // 3. Explicit isolated dir is accepted without auto-cleanup ownership
        let isolated_dir = fake_home.join("isolated-smoke-data");
        let isolated_str = isolated_dir.to_string_lossy().into_owned();
        let (resolved_isolated, cleanup_3) = super::resolve_smoke_data_dir_with_inputs(
            Some(&isolated_str),
            Some(&home_str),
            None,
        )
        .unwrap();
        assert!(!cleanup_3);
        assert_eq!(resolved_isolated, isolated_dir);

        let _ = std::fs::remove_dir_all(&fake_home);
    }

    #[cfg(unix)]
    #[test]
    fn single_instance_lock_prevents_second_instance_and_releases_on_drop() {
        let base = std::env::temp_dir().join(format!(
            "oe-lock-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let lock_path = base.join("desktop.lock");

        let guard1 = acquire_instance_lock(&lock_path).expect("first lock acquisition succeeds");
        let second_err = acquire_instance_lock(&lock_path)
            .err()
            .expect("second lock acquisition must fail with AlreadyRunning");
        assert_eq!(
            second_err,
            InstanceLockError::AlreadyRunning(lock_path.clone())
        );

        drop(guard1);
        let guard2 =
            acquire_instance_lock(&lock_path).expect("lock succeeds again after guard drops");
        drop(guard2);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn prepare_clone_folder_grants_only_cloned_repo_not_parent() {
        let base = std::env::temp_dir().join(format!(
            "oe-prepare-clone-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let parent = base.join("Code");
        std::fs::create_dir_all(&parent).unwrap();
        let config_path = base.join("config.json");
        let mut cfg = DesktopConfig::default();

        let prepared = super::prepare_clone_folder_in_config(
            &mut cfg,
            &config_path,
            parent.to_str().unwrap(),
            "owneverything-cloud",
            Some("ws_hq"),
            Some("mem_1"),
        )
        .expect("prepare_clone_folder_in_config should succeed");

        let canonical_parent = std::fs::canonicalize(&parent)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let expected_target = std::fs::canonicalize(parent.join("owneverything-cloud"))
            .unwrap()
            .to_string_lossy()
            .into_owned();

        assert_eq!(prepared.target_dir, expected_target);
        assert!(std::path::Path::new(&prepared.target_dir).is_dir());
        assert_eq!(prepared.granted_folders, vec![expected_target.clone()]);
        assert!(
            !cfg.scoped_granted_folders
                .iter()
                .any(|g| g.path == canonical_parent),
            "Parent directory must never be granted when preparing a clone folder"
        );
        assert!(
            !cfg.granted_folders.iter().any(|p| p == &canonical_parent),
            "Legacy global grants must never include parent directory"
        );

        // Existing target directory is rejected
        let conflict = super::prepare_clone_folder_in_config(
            &mut cfg,
            &config_path,
            parent.to_str().unwrap(),
            "owneverything-cloud",
            Some("ws_hq"),
            Some("mem_1"),
        )
        .unwrap_err();
        assert!(conflict.contains("already exists"));

        // Path traversal / invalid repo names are rejected
        for bad in ["", ".", "..", "../escape", "a/b", "repo name"] {
            assert!(
                super::prepare_clone_folder_in_config(
                    &mut cfg,
                    &config_path,
                    parent.to_str().unwrap(),
                    bad,
                    Some("ws_hq"),
                    Some("mem_1"),
                )
                .is_err(),
                "expected invalid repo name {bad:?} to fail"
            );
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn wall_clock_wake_jump_detector_handles_normal_ticks_clock_skew_and_wake() {
        let prev_i = Instant::now();
        let prev_s = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let threshold = Duration::from_secs(15);

        // Normal 5s tick -> None
        assert_eq!(
            detect_wall_clock_wake_jump(
                prev_i,
                prev_s,
                prev_i + Duration::from_secs(5),
                prev_s + Duration::from_secs(5),
                threshold,
            ),
            None
        );

        // Backward NTP adjustment -> None
        assert_eq!(
            detect_wall_clock_wake_jump(
                prev_i,
                prev_s,
                prev_i + Duration::from_secs(5),
                prev_s - Duration::from_secs(20),
                threshold,
            ),
            None
        );

        // Sleep/wake jump: monotonic advanced 5s, wall clock jumped 45s -> Some(40s)
        assert_eq!(
            detect_wall_clock_wake_jump(
                prev_i,
                prev_s,
                prev_i + Duration::from_secs(5),
                prev_s + Duration::from_secs(45),
                threshold,
            ),
            Some(Duration::from_secs(40))
        );
    }

    #[test]
    fn close_to_tray_policy_keeps_active_cloud_turns_alive() {
        // WindowClose with active cloud turn hides main window instead of quitting
        assert_eq!(
            evaluate_desktop_run_event_policy(
                DesktopRunEventKind::WindowClose,
                false,
                1,
                false,
                false,
                false,
                true,
            ),
            DesktopLifecycleAction::HideMainWindowAndKeepLocalAlive
        );
        // WindowClose with paired workspaces and keep_running_in_tray=true hides main window
        assert_eq!(
            evaluate_desktop_run_event_policy(
                DesktopRunEventKind::WindowClose,
                false,
                0,
                true,
                true,
                false,
                true,
            ),
            DesktopLifecycleAction::HideMainWindowAndKeepLocalAlive
        );
        // WindowClose with paired workspaces and keep_running_in_tray=false allows exit
        assert_eq!(
            evaluate_desktop_run_event_policy(
                DesktopRunEventKind::WindowClose,
                false,
                0,
                false,
                true,
                false,
                true,
            ),
            DesktopLifecycleAction::AllowDefaultExit
        );
        // ExitRequested (OS Cmd+Q / Dock Quit) ALWAYS allows default exit even when local/turns/tray are active
        assert_eq!(
            evaluate_desktop_run_event_policy(
                DesktopRunEventKind::ExitRequested,
                true,
                3,
                true,
                true,
                false,
                true,
            ),
            DesktopLifecycleAction::AllowDefaultExit
        );
        // Explicit quit on WindowClose overrides active turns
        assert_eq!(
            evaluate_desktop_run_event_policy(
                DesktopRunEventKind::WindowClose,
                false,
                3,
                true,
                true,
                true,
                true,
            ),
            DesktopLifecycleAction::AllowDefaultExit
        );
        // Missing tray allows exit
        assert_eq!(
            evaluate_desktop_run_event_policy(
                DesktopRunEventKind::WindowClose,
                false,
                3,
                true,
                true,
                false,
                false,
            ),
            DesktopLifecycleAction::AllowDefaultExit
        );
    }

    #[test]
    fn sanitize_notification_body_redacts_tokens_collapses_whitespace_and_clamps() {
        let dirty = "Line1\n\tLine2\r\nBearer eyJhbGciOiJIUzI1NiJ9.abc oe_user_secret123 oe_run_456 sk-proj-xyz987 end";
        let clean = sanitize_notification_body(dirty);
        assert!(!clean.contains('\n'));
        assert!(!clean.contains('\r'));
        assert!(!clean.contains('\t'));
        assert!(!clean.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!clean.contains("oe_user_secret123"));
        assert!(!clean.contains("oe_run_456"));
        assert!(!clean.contains("sk-proj-xyz987"));
        assert!(clean.contains("Bearer [REDACTED]"));
        assert!(clean.contains("[REDACTED]"));

        let long = "a".repeat(200);
        let clamped = sanitize_notification_body(&long);
        assert_eq!(clamped.chars().count(), 140);
        assert!(clamped.ends_with("..."));

        // Multi-byte UTF-8 punctuation and emojis around byte offset 7 must never panic
        assert_eq!(sanitize_notification_body("Run: — ok"), "Run: — ok");
        assert_eq!(sanitize_notification_body("Done ✅"), "Done ✅");
        let utf8_with_bearer = "“Task · build… — ✅” bearer secret_tok_999 finished";
        let utf8_clean = sanitize_notification_body(utf8_with_bearer);
        assert!(!utf8_clean.contains("secret_tok_999"));
        assert!(utf8_clean.contains("Bearer [REDACTED]"));
        assert!(utf8_clean.contains("“Task · build… — ✅”"));

        // Filesystem paths (Unix/macOS/Windows) and JS/Rust stack frames are redacted
        let paths_and_stack = concat!(
            "Failed reading /Users/alice/.ssh/id_rsa and /private/var/folders/x/y/secret.db ",
            "plus /tmp/run-1.log and C:\\Users\\alice\\AppData\\Local\\app.db\n",
            "    at runTurn (file:///Users/alice/app/src/index.ts:42:9)\n",
            "    at file:///private/tmp/worker.mjs:10:2\n",
            "    at crates/host/src/main.rs:88:5"
        );
        let paths_clean = sanitize_notification_body(paths_and_stack);
        assert!(!paths_clean.contains("/Users/alice"));
        assert!(!paths_clean.contains("/private/var"));
        assert!(!paths_clean.contains("/tmp/run-1"));
        assert!(!paths_clean.contains("C:\\Users\\alice"));
        assert!(!paths_clean.contains("runTurn"));
        assert!(!paths_clean.contains("worker.mjs"));
        assert!(!paths_clean.contains("main.rs:88"));
        assert!(paths_clean.contains("Failed reading [REDACTED]"));

        // Normal prose with "at" and parenthetical details stays intact
        assert_eq!(
            sanitize_notification_body("Stopped at step 2 (user cancelled)"),
            "Stopped at step 2 (user cancelled)"
        );

        // Multi-whitespace / tab / newline Bearer tokens must be redacted after whitespace collapse
        for variant in ["Bearer  secret123", "Bearer\tsecret123", "Bearer\nsecret123"] {
            let cleaned = sanitize_notification_body(variant);
            assert!(
                !cleaned.contains("secret123"),
                "variant {variant:?} leaked token: {cleaned}"
            );
            assert_eq!(cleaned, "Bearer [REDACTED]");
        }

        let approval_payload = serde_json::json!({
            "workspaceName": "Studio Bearer  ws_tok_888",
            "action": "http.post",
            "stepTitle": "Call API with Bearer\tsecret123 and Bearer\nsecret456"
        });
        let (approval_title, approval_body) = format_approval_notification(&approval_payload);
        assert!(!approval_title.contains("ws_tok_888"));
        assert!(approval_title.contains("Bearer [REDACTED]"));
        assert!(!approval_body.contains("secret123"));
        assert!(!approval_body.contains("secret456"));
        assert!(approval_body.contains("Bearer [REDACTED]"));
    }

    #[test]
    fn should_dispatch_os_notification_enforces_prefs_focus_and_cooldowns() {
        let mut cooldowns = HashMap::new();
        let t0 = Instant::now();
        let default_prefs = NotificationPrefs::default();

        // Foreground focus suppresses all notification kinds when notify_when_focused == false
        assert!(!should_dispatch_os_notification(
            &default_prefs,
            NotificationKind::Completed,
            true,
            Some("thread:t1"),
            &mut cooldowns,
            t0,
        ));
        assert!(!should_dispatch_os_notification(
            &default_prefs,
            NotificationKind::Failed,
            true,
            Some("thread:t1"),
            &mut cooldowns,
            t0,
        ));
        assert!(!should_dispatch_os_notification(
            &default_prefs,
            NotificationKind::Attention,
            true,
            Some("approval:a1"),
            &mut cooldowns,
            t0,
        ));

        // Background dispatches, and 10s thread cooldown throttles repeats within same category
        assert!(should_dispatch_os_notification(
            &default_prefs,
            NotificationKind::Completed,
            false,
            Some("thread:t1"),
            &mut cooldowns,
            t0,
        ));
        // A failed notification 100ms after completed on the SAME thread must NOT be suppressed
        assert!(should_dispatch_os_notification(
            &default_prefs,
            NotificationKind::Failed,
            false,
            Some("thread:t1"),
            &mut cooldowns,
            t0 + Duration::from_millis(100),
        ));
        assert!(!should_dispatch_os_notification(
            &default_prefs,
            NotificationKind::Completed,
            false,
            Some("thread:t1"),
            &mut cooldowns,
            t0 + Duration::from_secs(5),
        ));
        assert!(!should_dispatch_os_notification(
            &default_prefs,
            NotificationKind::Failed,
            false,
            Some("thread:t1"),
            &mut cooldowns,
            t0 + Duration::from_secs(5),
        ));
        assert!(should_dispatch_os_notification(
            &default_prefs,
            NotificationKind::Completed,
            false,
            Some("thread:t1"),
            &mut cooldowns,
            t0 + Duration::from_secs(11),
        ));
        // Attention notification on a fresh thread is also independent of an earlier Completed notification
        assert!(should_dispatch_os_notification(
            &default_prefs,
            NotificationKind::Completed,
            false,
            Some("thread:t-attn"),
            &mut cooldowns,
            t0,
        ));
        assert!(should_dispatch_os_notification(
            &default_prefs,
            NotificationKind::Attention,
            false,
            Some("thread:t-attn"),
            &mut cooldowns,
            t0 + Duration::from_millis(100),
        ));

        // Approval dedup suppresses duplicate approvalId
        assert!(should_dispatch_os_notification(
            &default_prefs,
            NotificationKind::Attention,
            false,
            Some("approval:apr-1"),
            &mut cooldowns,
            t0,
        ));
        assert!(!should_dispatch_os_notification(
            &default_prefs,
            NotificationKind::Attention,
            false,
            Some("approval:apr-1"),
            &mut cooldowns,
            t0 + Duration::from_secs(30),
        ));

        // Toggling prefs off disables matching kinds; global enabled=false disables all
        let quiet_completion = NotificationPrefs {
            notify_on_completion: false,
            notify_when_focused: true,
            ..NotificationPrefs::default()
        };
        assert!(!should_dispatch_os_notification(
            &quiet_completion,
            NotificationKind::Completed,
            true,
            Some("thread:t2"),
            &mut cooldowns,
            t0,
        ));
        assert!(should_dispatch_os_notification(
            &quiet_completion,
            NotificationKind::Failed,
            true,
            Some("thread:t2"),
            &mut cooldowns,
            t0,
        ));
        let disabled_all = NotificationPrefs {
            enabled: false,
            ..NotificationPrefs::default()
        };
        assert!(!should_dispatch_os_notification(
            &disabled_all,
            NotificationKind::Attention,
            false,
            None,
            &mut cooldowns,
            t0,
        ));

        // Bounded map cap at 256 entries
        for idx in 0..300 {
            let key = format!("thread:cap-{idx}");
            let _ = should_dispatch_os_notification(
                &default_prefs,
                NotificationKind::Completed,
                false,
                Some(&key),
                &mut cooldowns,
                t0 + Duration::from_millis(idx as u64),
            );
            assert!(cooldowns.len() <= 256);
        }
    }

    #[test]
    fn format_tray_status_label_reflects_turns_keep_awake_and_attention() {
        assert_eq!(format_tray_status_label(0, false, 0), "Idle");
        assert_eq!(format_tray_status_label(0, false, 3), "3 waiting on you");
        assert_eq!(format_tray_status_label(2, false, 3), "2 running");
        assert_eq!(
            format_tray_status_label(2, true, 3),
            "2 running · Stay awake"
        );
    }

    #[test]
    fn local_credentials_roundtrip_and_strip_bootstrapped_credentials_from_result() {
        use crate::keychain::{
            generate_installation_id, get_local_owner_email, get_local_owner_password,
            get_local_personal_token,
        };

        let store = InMemoryTokenStore::default();
        let fresh_id = generate_installation_id().unwrap();
        let cfg = DesktopConfig {
            local_installation_id: Some(fresh_id.clone()),
            ..DesktopConfig::default()
        };
        let initial = collect_local_credentials_payload(&cfg, &store)
            .unwrap()
            .expect("config installation_id should yield credentials payload");
        assert_eq!(initial.installation_id, fresh_id);
        assert_eq!(initial.personal_token, None);
        assert_eq!(initial.owner_email, None);
        assert_eq!(initial.owner_password, None);

        // Read-only: must not write local_installation_id into secret storage.
        assert_eq!(crate::keychain::get_local_installation_id(&store).unwrap(), None);

        let mut sidecar_result = serde_json::json!({
            "ok": true,
            "origin": "http://127.0.0.1:4321",
            "bootstrappedLocalCredentials": {
                "personalToken": "oe_user_local_bootstrapped_123",
                "ownerEmail": "local@owneverything.local",
                "ownerPassword": "super-secret-bootstrap-password-24chars"
            }
        });
        persist_bootstrapped_local_credentials(&store, &mut sidecar_result).unwrap();

        // Credentials must be stripped from result immediately
        assert!(sidecar_result.get("bootstrappedLocalCredentials").is_none());

        // Persisted cleanly in secret storage under dedicated local:* keys
        assert_eq!(
            get_local_personal_token(&store).unwrap(),
            Some("oe_user_local_bootstrapped_123".to_string())
        );
        assert_eq!(
            get_local_owner_email(&store).unwrap(),
            Some("local@owneverything.local".to_string())
        );
        assert_eq!(
            get_local_owner_password(&store)
                .unwrap()
                .map(|s| s.expose().to_string()),
            Some("super-secret-bootstrap-password-24chars".to_string())
        );

        let ctx = build_sidecar_init_context(
            PathBuf::from("/tmp/app-data"),
            PathBuf::from("/tmp/data"),
            &cfg,
            &store,
        );
        let creds = ctx.local_credentials.expect("local credentials included");
        assert_eq!(creds.installation_id, initial.installation_id);
        assert_eq!(
            creds.personal_token.as_deref(),
            Some("oe_user_local_bootstrapped_123")
        );
        assert_eq!(creds.owner_email.as_deref(), Some("local@owneverything.local"));
        assert_eq!(
            creds.owner_password.as_deref(),
            Some("super-secret-bootstrap-password-24chars")
        );
    }

    #[test]
    fn pair_workspace_input_debug_redacts_token() {
        let input = PairWorkspaceInput {
            name: "Studio".to_string(),
            base_url: "https://workspace.example.com".to_string(),
            token: "oe_user_super_secret_pair_token".to_string(),
        };
        let dbg = format!("{input:?}");
        assert!(dbg.contains("Studio"));
        assert!(!dbg.contains("oe_user_super_secret_pair_token"));
        assert!(dbg.contains("[REDACTED]"));
    }

    #[test]
    fn validate_granted_folder_path_rejects_relative_traversal_and_files() {
        let base = std::env::temp_dir().join(format!(
            "oe-folder-val-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let sub = base.join("subdir");
        std::fs::create_dir_all(&sub).unwrap();
        let file_path = base.join("not-a-dir.txt");
        std::fs::write(&file_path, "hi").unwrap();

        assert!(validate_granted_folder_path("").is_err());
        assert!(validate_granted_folder_path("./relative").is_err());
        assert!(validate_granted_folder_path("relative/path").is_err());
        let traversal = format!("{}/../subdir", sub.display());
        assert!(validate_granted_folder_path(&traversal).is_err());
        assert!(validate_granted_folder_path(&file_path.to_string_lossy()).is_err());

        let valid = validate_granted_folder_path(&sub.to_string_lossy()).unwrap();
        assert_eq!(
            valid,
            std::fs::canonicalize(&sub).unwrap().to_string_lossy()
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn instance_lock_lives_in_app_data_dir_and_fails_closed_on_io_errors() {
        let base = std::env::temp_dir().join(format!(
            "oe-lock-failclosed-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&base).unwrap();

        let expected = resolve_instance_lock_path(&base);
        assert_eq!(expected, base.join("desktop.lock"));

        // Non-WouldBlock lock error (parent path is a regular file, not a directory) must fail closed
        let file_as_dir = base.join("not_a_dir");
        std::fs::write(&file_as_dir, "occupied").unwrap();
        let invalid_lock = resolve_instance_lock_path(&file_as_dir);
        let err = acquire_instance_lock(&invalid_lock)
            .err()
            .expect("must fail closed on non-WouldBlock IO error");
        assert!(matches!(err, InstanceLockError::Io(_)));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn reset_local_runtime_clears_stale_node_running_on_sidecar_stop() {
        let rt = Mutex::new(LocalRuntimeState {
            node_running: true,
            local_origin: Some("http://127.0.0.1:4321".to_string()),
            mcp_url: Some("http://127.0.0.1:4321/api/mcp".to_string()),
            external_database_url: None,
            session_id: Some("0123456789abcdef0123456789abcdef".to_string()),
        });
        reset_local_runtime_on_sidecar_stop(&rt);
        let guard = rt.lock().unwrap();
        assert!(!guard.node_running);
        assert!(guard.local_origin.is_none());
        assert!(guard.mcp_url.is_none());
        assert!(guard.session_id.is_none());
    }

    #[test]
    fn keep_awake_manager_reports_active_status_accurately() {
        let mgr = KeepAwakeManager::default();
        assert!(!mgr.sync_active_turns(0));

        #[cfg(target_os = "macos")]
        {
            if std::path::Path::new("/usr/bin/caffeinate").is_file() {
                assert!(mgr.sync_active_turns(1));
                assert!(mgr.sync_active_turns(2));
                assert!(!mgr.sync_active_turns(0));
            }
        }
    }

    #[test]
    fn byok_init_context_and_hints_never_expose_raw_secrets() {
        use crate::keychain::set_byok_credential;

        assert_eq!(format_byok_key_hint("short"), "configured");
        assert_eq!(
            format_byok_key_hint("sk-ant-api03-1234567890abcdef4f9a"),
            "sk-ant-…4f9a"
        );
        assert_eq!(format_byok_key_hint("AIzaSy12345678"), "AIz…5678");

        let store = InMemoryTokenStore::default();
        set_byok_credential(&store, "anthropic", "sk-ant-secret-value-9988").unwrap();
        set_byok_credential(&store, "google", "AIzaSySecretGoogleKey7766").unwrap();

        let ctx = build_sidecar_init_context(
            PathBuf::from("/tmp/app-data"),
            PathBuf::from("/tmp/data"),
            &DesktopConfig::default(),
            &store,
        );
        assert_eq!(
            ctx.byok_credentials.get("anthropic").map(String::as_str),
            Some("sk-ant-secret-value-9988")
        );
        assert_eq!(
            ctx.byok_credentials.get("google").map(String::as_str),
            Some("AIzaSySecretGoogleKey7766")
        );
        assert!(!ctx.byok_credentials.contains_key("openai"));

        let dbg = format!("{ctx:?}");
        assert!(!dbg.contains("sk-ant-secret-value-9988"));
        assert!(!dbg.contains("AIzaSySecretGoogleKey7766"));
        assert!(dbg.contains("[REDACTED]"));
    }

    #[test]
    fn upsert_paired_workspace_deduplicates_by_base_url_and_persists_auth_origins() {
        use crate::keychain::get_paired_workspace_token;

        let temp_root = std::env::temp_dir().join(format!(
            "oe-upsert-ws-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_root).unwrap();
        let state = create_test_app_state(&temp_root);

        let first = super::upsert_paired_workspace(
            &state,
            "HQ",
            "https://workspace.example.com/projects",
            "oe_user_first_token",
            Some("https://cloud.owneverything.ai/open".to_string()),
            Some("https://idp.example.org/authorize".to_string()),
        )
        .unwrap();
        assert_eq!(first.base_url, "https://workspace.example.com");
        assert!(first.has_token);

        let saved_first = super::load_config(&state.config_path);
        let first_session_id = saved_first.workspaces[0]
            .session_id
            .clone()
            .expect("first pairing must allocate isolated WebView session_id");

        // Re-pairing the same normalized origin updates in place AND rotates session_id
        // so Account B starts in a fresh isolated WebView cookie store.
        let second = super::upsert_paired_workspace(
            &state,
            "HQ Renamed",
            "https://workspace.example.com/",
            "oe_user_second_token",
            None,
            Some("https://idp2.example.org/oauth".to_string()),
        )
        .unwrap();
        assert_eq!(second.id, first.id);
        assert_eq!(second.name, "HQ Renamed");
        assert_eq!(
            get_paired_workspace_token(state.token_store.as_ref(), &first.id).unwrap(),
            Some("oe_user_second_token".to_string())
        );

        let saved = super::load_config(&state.config_path);
        assert_eq!(saved.workspaces.len(), 1);
        let second_session_id = saved.workspaces[0]
            .session_id
            .clone()
            .expect("re-pairing must allocate a fresh session_id");
        assert_ne!(
            first_session_id, second_session_id,
            "re-pairing must rotate WebView profile session_id to isolate browser cookies"
        );
        assert_ne!(
            super::webview_profile_bytes_from_session(Some(&first_session_id), &first.id),
            super::webview_profile_bytes_from_session(Some(&second_session_id), &first.id),
        );
        assert_eq!(
            saved.workspaces[0].console_origin.as_deref(),
            Some("https://cloud.owneverything.ai")
        );
        assert_eq!(
            saved.workspaces[0].oidc_origin.as_deref(),
            Some("https://idp2.example.org")
        );

        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[tokio::test]
    async fn inline_workspace_view_attaches_and_respects_oauth_precedence() {
        use tauri::Manager;

        let temp_root = std::env::temp_dir().join(format!(
            "oe-inline-wv-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_root).unwrap();
        let state = create_test_app_state(&temp_root);

        let ws = super::upsert_paired_workspace(
            &state,
            "Studio",
            "https://workspace.example.com",
            "oe_user_token_123",
            Some("https://cloud.owneverything.ai".to_string()),
            None,
        )
        .unwrap();

        let app = build_mock_cockpit_app(Arc::clone(&state));
        let main_window = tauri::window::WindowBuilder::new(&app, "main")
            .inner_size(1220.0, 820.0)
            .build()
            .expect("main mock window");
        let _main_wv = main_window
            .add_child(
                tauri::webview::WebviewBuilder::new(
                    "main",
                    tauri::WebviewUrl::App("index.html".into()),
                )
                .use_https_scheme(true),
                tauri::LogicalPosition::new(0.0, 0.0),
                tauri::LogicalSize::new(1220.0, 820.0),
            )
            .expect("main mock webview");

        let bounds = crate::ipc_policy::InlineWebviewBounds {
            x: 48.0,
            y: 0.0,
            width: 1172.0,
            height: 820.0,
        };
        // Stage a pending handoff token + verifier (as OAuth exchange does) and verify
        // that set_inline_workspace_view_inner consumes it synchronously and registers
        // the verifier for WebView delivery, and close_workspace_child_webview clears it.
        state.pending_handoffs.lock().unwrap().insert(
            ws.id.clone(),
            super::PendingDesktopHandoff {
                exchange_url: "https://workspace.example.com/api/auth/desktop/handoff".to_string(),
                handoff_token: crate::keychain::SecretString::new("handoff_tok_123".to_string()),
                verifier: crate::keychain::SecretString::new(
                    "verifier_abcdefghijklmnopqrstuvwxyz0123456789".to_string(),
                ),
                created_at: std::time::Instant::now(),
            },
        );
        super::set_inline_workspace_view_inner(
            app.handle(),
            &state,
            super::SetInlineWorkspaceViewInput {
                visible: true,
                workspace_id: Some(ws.id.clone()),
                route: Some(crate::ipc_policy::WorkspaceRouteTarget {
                    module: "projects".to_string(),
                    record_type: None,
                    record_id: None,
                }),
                bounds: Some(bounds),
            },
        )
        .unwrap();

        let ws_label = super::workspace_window_label(&ws.id);
        assert!(app.get_webview(&ws_label).is_some());
        assert!(
            state.pending_handoffs.lock().unwrap().is_empty(),
            "pending handoff must be consumed once on first inline attach"
        );
        assert!(
            state
                .active_handoff_verifiers
                .lock()
                .unwrap()
                .contains_key(&ws_label),
            "active verifier must be staged for the attached child WebView"
        );

        // Active system-browser OAuth flow hides workspace child webviews until cancelled
        let oauth_label = crate::oauth::oauth_webview_label("flowabc123");
        let (cancel_tx, _cancel_rx) = tokio::sync::watch::channel(false);
        *state.oauth_flow.lock().unwrap() = Some(crate::oauth::ActiveOAuthFlow {
            flow_id: "flowabc123".to_string(),
            webview_label: oauth_label.clone(),
            base_url: "https://workspace.example.com".to_string(),
            authorize_url: Some(
                "https://workspace.example.com/api/mcp/oauth/authorize?client_id=c1".to_string(),
            ),
            cancel_tx,
        });

        super::set_inline_workspace_view_inner(
            app.handle(),
            &state,
            super::SetInlineWorkspaceViewInput {
                visible: false,
                workspace_id: None,
                route: None,
                bounds: None,
            },
        )
        .unwrap();
        super::set_inline_workspace_view_inner(
            app.handle(),
            &state,
            super::SetInlineWorkspaceViewInput {
                visible: true,
                workspace_id: Some(ws.id),
                route: None,
                bounds: Some(crate::ipc_policy::InlineWebviewBounds {
                    x: 48.0,
                    y: 44.0,
                    width: 1172.0,
                    height: 776.0,
                }),
            },
        )
        .unwrap();
        assert!(app.get_webview(&oauth_label).is_none());

        super::close_workspace_child_webview(app.handle(), &state, &ws_label, true);
        assert!(
            !state
                .active_handoff_verifiers
                .lock()
                .unwrap()
                .contains_key(&ws_label),
            "closing child webview must clear any staged verifier"
        );

        // Atomic OAuth commit point: once clear_oauth_flow_if_matches claims the flow,
        // a concurrent cancel_active_oauth_flow returns false and cannot cancel the commit.
        let claimed = super::clear_oauth_flow_if_matches(&state, "flowabc123");
        assert!(claimed.is_some());
        assert!(state.oauth_flow.lock().unwrap().is_none());
        assert!(!super::cancel_active_oauth_flow(
            app.handle(),
            &state,
            Some("flowabc123"),
            false,
        ));
        assert!(state.oauth_flow.lock().unwrap().is_none());

        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[tokio::test]
    async fn inline_workspace_view_succeeds_while_oauth_flow_is_preparing_without_webview() {
        use tauri::Manager;

        let temp_root = std::env::temp_dir().join(format!(
            "oe-inline-preparing-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_root).unwrap();
        let state = create_test_app_state(&temp_root);

        let app = build_mock_cockpit_app(Arc::clone(&state));
        let main_window = tauri::window::WindowBuilder::new(&app, "main")
            .inner_size(1220.0, 820.0)
            .build()
            .expect("main mock window");
        let _main_wv = main_window
            .add_child(
                tauri::webview::WebviewBuilder::new(
                    "main",
                    tauri::WebviewUrl::App("index.html".into()),
                )
                .use_https_scheme(true),
                tauri::LogicalPosition::new(0.0, 0.0),
                tauri::LogicalSize::new(1220.0, 820.0),
            )
            .expect("main mock webview");

        // OAuth flow is registered during `preparing` BEFORE the child WebView is attached.
        let oauth_label = crate::oauth::oauth_webview_label("preparingflow1");
        let (cancel_tx, _cancel_rx) = tokio::sync::watch::channel(false);
        *state.oauth_flow.lock().unwrap() = Some(crate::oauth::ActiveOAuthFlow {
            flow_id: "preparingflow1".to_string(),
            webview_label: oauth_label.clone(),
            base_url: "https://workspace.example.com".to_string(),
            authorize_url: None,
            cancel_tx,
        });
        assert!(app.get_webview(&oauth_label).is_none());

        // Resize / visible=true without workspaceId must return Ok(()) instead of failing.
        super::set_inline_workspace_view_inner(
            app.handle(),
            &state,
            super::SetInlineWorkspaceViewInput {
                visible: true,
                workspace_id: None,
                route: None,
                bounds: Some(crate::ipc_policy::InlineWebviewBounds {
                    x: 48.0,
                    y: 44.0,
                    width: 1172.0,
                    height: 776.0,
                }),
            },
        )
        .unwrap();

        // visible=false while preparing must also return Ok(()).
        super::set_inline_workspace_view_inner(
            app.handle(),
            &state,
            super::SetInlineWorkspaceViewInput {
                visible: false,
                workspace_id: None,
                route: None,
                bounds: None,
            },
        )
        .unwrap();

        // Invalid bounds must still be rejected.
        assert!(
            super::set_inline_workspace_view_inner(
                app.handle(),
                &state,
                super::SetInlineWorkspaceViewInput {
                    visible: true,
                    workspace_id: None,
                    route: None,
                    bounds: Some(crate::ipc_policy::InlineWebviewBounds {
                        x: -5.0,
                        y: 44.0,
                        width: 1172.0,
                        height: 776.0,
                    }),
                },
            )
            .is_err()
        );

        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn reload_inline_workspace_view_validates_id_and_evicts_stale_session() {
        use tauri::Manager;

        let temp_root = std::env::temp_dir().join(format!(
            "oe-reload-inline-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_root).unwrap();
        let state = create_test_app_state(&temp_root);
        {
            let mut cfg = state.config.lock().unwrap();
            cfg.workspaces.push(super::PairedWorkspaceRecord {
                id: "ws-reload".to_string(),
                name: "Reload Test".to_string(),
                base_url: "https://workspace.example.com".to_string(),
                console_origin: None,
                oidc_origin: None,
                session_id: Some("session-current".to_string()),
            });
        }

        let app = build_mock_cockpit_app(Arc::clone(&state));
        let main_window = tauri::window::WindowBuilder::new(&app, "main")
            .inner_size(1220.0, 820.0)
            .build()
            .expect("main mock window");
        let _main_wv = main_window
            .add_child(
                tauri::webview::WebviewBuilder::new(
                    "main",
                    tauri::WebviewUrl::App("index.html".into()),
                )
                .use_https_scheme(true),
                tauri::LogicalPosition::new(0.0, 0.0),
                tauri::LogicalSize::new(1220.0, 820.0),
            )
            .expect("main mock webview");

        // Rejects empty and invalid workspace IDs.
        assert!(super::reload_inline_workspace_view_inner(app.handle(), &state, "   ").is_err());
        assert!(
            super::reload_inline_workspace_view_inner(app.handle(), &state, "../evil").is_err()
        );

        // No-op when child WebView does not exist yet.
        super::reload_inline_workspace_view_inner(app.handle(), &state, "ws-reload").unwrap();

        // Attach child WebView via normal inline show, then verify reload succeeds.
        super::set_inline_workspace_view_inner(
            app.handle(),
            &state,
            super::SetInlineWorkspaceViewInput {
                visible: true,
                workspace_id: Some("ws-reload".to_string()),
                route: None,
                bounds: Some(crate::ipc_policy::InlineWebviewBounds {
                    x: 48.0,
                    y: 0.0,
                    width: 1172.0,
                    height: 820.0,
                }),
            },
        )
        .unwrap();
        let label = super::workspace_window_label("ws-reload");
        assert!(app.get_webview(&label).is_some());
        super::reload_inline_workspace_view_inner(app.handle(), &state, "ws-reload").unwrap();
        assert!(app.get_webview(&label).is_some());

        // Pending handoff or in-flight handoff verifier makes reload a no-op (never evicts or interrupts).
        {
            let mut pending = state.pending_handoffs.lock().unwrap();
            pending.insert(
                "ws-reload".to_string(),
                super::PendingDesktopHandoff {
                    handoff_token: crate::keychain::SecretString::new("handoff-tok".to_string()),
                    exchange_url: "https://workspace.example.com/api/auth/desktop/handoff"
                        .to_string(),
                    verifier: crate::keychain::SecretString::new(
                        "a".repeat(48),
                    ),
                    created_at: std::time::Instant::now(),
                },
            );
        }
        super::reload_inline_workspace_view_inner(app.handle(), &state, "ws-reload").unwrap();
        assert!(
            state
                .pending_handoffs
                .lock()
                .unwrap()
                .contains_key("ws-reload")
        );
        state.pending_handoffs.lock().unwrap().remove("ws-reload");

        {
            let mut verifiers = state.active_handoff_verifiers.lock().unwrap();
            verifiers.insert(
                label.clone(),
                crate::keychain::SecretString::new("b".repeat(48)),
            );
        }
        super::reload_inline_workspace_view_inner(app.handle(), &state, "ws-reload").unwrap();
        assert!(
            state
                .active_handoff_verifiers
                .lock()
                .unwrap()
                .contains_key(&label)
        );
        state
            .active_handoff_verifiers
            .lock()
            .unwrap()
            .remove(&label);

        // Rotate persisted session_id without re-attaching -> reload evicts stale child instead of reloading it.
        {
            let mut cfg = state.config.lock().unwrap();
            cfg.workspaces[0].session_id = Some("session-rotated".to_string());
        }
        super::reload_inline_workspace_view_inner(app.handle(), &state, "ws-reload").unwrap();
        assert!(
            state
                .active_webview_sessions
                .lock()
                .unwrap()
                .get(&label)
                .is_none()
        );

        assert!(super::DESKTOP_EMBED_INIT_SCRIPT.contains("MutationObserver"));
        assert!(super::DESKTOP_EMBED_REINFORCE_SCRIPT.contains("oeDesktopEmbed"));

        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn scoped_granted_folders_enforce_workspace_and_member_isolation_and_preserve_legacy_none() {
        let temp_root = std::env::temp_dir().join(format!(
            "oe-scoped-grants-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let repo_a = temp_root.join("repo-a");
        let repo_b = temp_root.join("repo-b");
        let repo_shared = temp_root.join("repo-shared");
        let legacy_dir = temp_root.join("legacy-dir");
        std::fs::create_dir_all(&repo_a).unwrap();
        std::fs::create_dir_all(&repo_b).unwrap();
        std::fs::create_dir_all(&repo_shared).unwrap();
        std::fs::create_dir_all(&legacy_dir).unwrap();

        let canon_a = std::fs::canonicalize(&repo_a).unwrap().to_string_lossy().into_owned();
        let canon_b = std::fs::canonicalize(&repo_b).unwrap().to_string_lossy().into_owned();
        let canon_shared = std::fs::canonicalize(&repo_shared).unwrap().to_string_lossy().into_owned();
        let canon_legacy = std::fs::canonicalize(&legacy_dir).unwrap().to_string_lossy().into_owned();

        let config_path = temp_root.join("paired-desktop.json");
        let mut cfg = DesktopConfig {
            granted_folders: vec![canon_legacy.clone()],
            ..DesktopConfig::default()
        };

        // Legacy granted_folders is returned ONLY when workspace_id is None and NEVER leaks to workspaces.
        assert_eq!(
            super::list_granted_folders_in_config(&cfg, None, None).unwrap(),
            vec![canon_legacy.clone()]
        );
        assert!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), None)
                .unwrap()
                .is_empty(),
            "legacy global granted_folders must never be silently assigned to a workspace"
        );
        assert!(super::list_granted_folders_in_config(&cfg, Some("   "), None).is_err());

        // Unresolved/placeholder grants ("" or "paired-member") match ONLY unresolved queries
        // and must NEVER match an authenticated explicit member_id.
        let added_unbound = super::add_granted_folder_in_config(
            &mut cfg,
            &config_path,
            &repo_shared.to_string_lossy(),
            Some("ws-1"),
            Some(" paired-member "),
        )
        .unwrap();
        assert_eq!(added_unbound, vec![canon_shared.clone()]);
        assert_eq!(cfg.scoped_granted_folders[0].member_id, "");
        assert_eq!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), None).unwrap(),
            vec![canon_shared.clone()]
        );
        assert_eq!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), Some("")).unwrap(),
            vec![canon_shared.clone()]
        );
        assert_eq!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), Some("paired-member"))
                .unwrap(),
            vec![canon_shared.clone()]
        );
        assert!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), Some("mem_alice"))
                .unwrap()
                .is_empty(),
            "unresolved grant must NEVER match authenticated explicit member_id mem_alice"
        );
        assert!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), Some("mem_bob"))
                .unwrap()
                .is_empty(),
            "unresolved grant must NEVER match authenticated explicit member_id mem_bob"
        );
        assert!(
            super::list_granted_folders_in_config(&cfg, Some("ws-2"), None)
                .unwrap()
                .is_empty()
        );

        // Explicit member_id grants are strictly isolated across members and workspaces.
        super::add_granted_folder_in_config(
            &mut cfg,
            &config_path,
            &repo_a.to_string_lossy(),
            Some("ws-1"),
            Some(" mem_alice "),
        )
        .unwrap();
        super::add_granted_folder_in_config(
            &mut cfg,
            &config_path,
            &repo_b.to_string_lossy(),
            Some("ws-2"),
            Some("mem_bob"),
        )
        .unwrap();

        assert_eq!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), Some("mem_alice")).unwrap(),
            vec![canon_a.clone()]
        );
        assert!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), Some("mem_bob"))
                .unwrap()
                .is_empty(),
            "mem_bob must never see mem_alice's or unresolved grants"
        );
        assert_eq!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), None).unwrap(),
            vec![canon_shared.clone()],
            "unresolved query must not see mem_alice's explicit bound grant"
        );
        assert_eq!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), Some("paired-member"))
                .unwrap(),
            vec![canon_shared.clone()]
        );
        assert_eq!(
            super::list_granted_folders_in_config(&cfg, Some("ws-2"), Some("mem_bob")).unwrap(),
            vec![canon_b.clone()]
        );

        // Explicit adoption binds an unresolved grant to explicit member_id and removes unresolved entry.
        assert!(
            super::adopt_unresolved_granted_folder_in_config(
                &mut cfg,
                &config_path,
                &repo_shared.to_string_lossy(),
                "ws-1",
                "mem_alice",
            )
            .unwrap()
        );
        assert_eq!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), Some("mem_alice")).unwrap(),
            vec![canon_a.clone(), canon_shared.clone()]
        );
        assert!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), None)
                .unwrap()
                .is_empty(),
            "adopted grant must no longer remain unresolved"
        );
        assert!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), Some("mem_bob"))
                .unwrap()
                .is_empty()
        );

        // Removing a grant with the wrong member_id or workspace_id is a no-op.
        super::remove_granted_folder_in_config(
            &mut cfg,
            &config_path,
            &canon_a,
            Some("ws-1"),
            Some("mem_bob"),
        )
        .unwrap();
        assert_eq!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), Some("mem_alice")).unwrap(),
            vec![canon_a.clone(), canon_shared.clone()]
        );

        // Removing with matching member_id removes only that grant.
        super::remove_granted_folder_in_config(
            &mut cfg,
            &config_path,
            &repo_a.to_string_lossy(),
            Some("ws-1"),
            Some("mem_alice"),
        )
        .unwrap();
        assert_eq!(
            super::list_granted_folders_in_config(&cfg, Some("ws-1"), Some("mem_alice")).unwrap(),
            vec![canon_shared.clone()]
        );

        // Stored "paired-member" in config JSON matches only unresolved queries, never explicit members.
        cfg.scoped_granted_folders.push(super::ScopedGrantedFolder {
            workspace_connection_id: "ws-3".to_string(),
            member_id: "paired-member".to_string(),
            path: canon_b.clone(),
        });
        assert!(
            super::list_granted_folders_in_config(&cfg, Some("ws-3"), Some("mem-9"))
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            super::list_granted_folders_in_config(&cfg, Some("ws-3"), None).unwrap(),
            vec![canon_b.clone()]
        );
        assert_eq!(
            super::list_granted_folders_in_config(&cfg, Some("ws-3"), Some("paired-member"))
                .unwrap(),
            vec![canon_b.clone()]
        );

        // Sidecar init context forwards both legacy granted_folders and scoped_granted_folders.
        let store = InMemoryTokenStore::default();
        let ctx = build_sidecar_init_context(
            temp_root.join("app-data"),
            temp_root.join("data"),
            &cfg,
            &store,
        );
        assert_eq!(ctx.granted_folders, vec![canon_legacy.clone()]);
        assert_eq!(ctx.scoped_granted_folders, cfg.scoped_granted_folders);

        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn desktop_granted_folder_commands_enforce_scope_via_tauri_ipc() {
        use tauri::Manager;

        let temp_root = std::env::temp_dir().join(format!(
            "oe-ipc-scoped-grants-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_root).unwrap();
        let state = create_test_app_state(&temp_root);
        {
            let mut cfg = state.config.lock().unwrap();
            cfg.granted_folders.push("/legacy/global".to_string());
            cfg.scoped_granted_folders.push(super::ScopedGrantedFolder {
                workspace_connection_id: "ws-1".to_string(),
                member_id: "mem-1".to_string(),
                path: "/repos/ws1-mem1".to_string(),
            });
            cfg.scoped_granted_folders.push(super::ScopedGrantedFolder {
                workspace_connection_id: "ws-1".to_string(),
                member_id: "paired-member".to_string(),
                path: "/repos/ws1-unbound".to_string(),
            });
            cfg.scoped_granted_folders.push(super::ScopedGrantedFolder {
                workspace_connection_id: "ws-2".to_string(),
                member_id: "mem-1".to_string(),
                path: "/repos/ws2-mem1".to_string(),
            });
        }

        let app = build_mock_cockpit_app(Arc::clone(&state));
        let main_window = tauri::window::WindowBuilder::new(&app, "main")
            .inner_size(1220.0, 820.0)
            .build()
            .expect("main mock window");
        let main_wv = main_window
            .add_child(
                tauri::webview::WebviewBuilder::new(
                    "main",
                    tauri::WebviewUrl::App("index.html".into()),
                )
                .use_https_scheme(true),
                tauri::LogicalPosition::new(0.0, 0.0),
                tauri::LogicalSize::new(1220.0, 820.0),
            )
            .expect("main mock webview");

        let local_ipc_url: url::Url = if cfg!(any(windows, target_os = "android")) {
            "https://tauri.localhost"
        } else {
            "tauri://localhost"
        }
        .parse()
        .unwrap();

        struct RefWv(tauri::Webview<tauri::test::MockRuntime>);
        impl AsRef<tauri::Webview<tauri::test::MockRuntime>> for RefWv {
            fn as_ref(&self) -> &tauri::Webview<tauri::test::MockRuntime> {
                &self.0
            }
        }
        let main_ref = RefWv(main_wv);

        // Empty body -> legacy granted_folders
        let legacy_res = tauri::test::get_ipc_response(
            &main_ref,
            tauri::webview::InvokeRequest {
                cmd: "desktop_list_granted_folders".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::default(),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .unwrap()
        .deserialize::<Vec<String>>()
        .unwrap();
        assert_eq!(legacy_res, vec!["/legacy/global".to_string()]);

        // Scoped workspace + member -> strictly isolated
        let ws1_mem1 = tauri::test::get_ipc_response(
            &main_ref,
            tauri::webview::InvokeRequest {
                cmd: "desktop_list_granted_folders".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "workspaceId": "ws-1",
                    "memberId": "mem-1",
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .unwrap()
        .deserialize::<Vec<String>>()
        .unwrap();
        assert_eq!(
            ws1_mem1,
            vec!["/repos/ws1-mem1".to_string()]
        );

        let ws1_mem2 = tauri::test::get_ipc_response(
            &main_ref,
            tauri::webview::InvokeRequest {
                cmd: "desktop_list_granted_folders".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "workspaceId": "ws-1",
                    "memberId": "mem-2",
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .unwrap()
        .deserialize::<Vec<String>>()
        .unwrap();
        assert!(ws1_mem2.is_empty());

        let ws1_unresolved = tauri::test::get_ipc_response(
            &main_ref,
            tauri::webview::InvokeRequest {
                cmd: "desktop_list_granted_folders".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "workspaceId": "ws-1",
                    "memberId": "paired-member",
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .unwrap()
        .deserialize::<Vec<String>>()
        .unwrap();
        assert_eq!(ws1_unresolved, vec!["/repos/ws1-unbound".to_string()]);

        // desktop_list_scoped_granted_folders returns all ScopedGrantedFolder records
        let scoped_all = tauri::test::get_ipc_response(
            &main_ref,
            tauri::webview::InvokeRequest {
                cmd: "desktop_list_scoped_granted_folders".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url,
                body: tauri::ipc::InvokeBody::default(),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .unwrap()
        .deserialize::<Vec<super::ScopedGrantedFolder>>()
        .unwrap();
        assert_eq!(scoped_all.len(), 3);
        assert_eq!(scoped_all[0].workspace_connection_id, "ws-1");
        assert_eq!(scoped_all[0].member_id, "mem-1");

        let _ = app.get_window("main");
        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn shutting_down_guards_tray_sidecar_events_and_webview_close() {
        use std::sync::atomic::Ordering;
        use tauri::Manager;

        let temp_root = std::env::temp_dir().join(format!(
            "oe-shutdown-guards-test-{}",
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_root).unwrap();
        let state = create_test_app_state(&temp_root);
        let app = build_mock_cockpit_app(Arc::clone(&state));
        let main_window = tauri::window::WindowBuilder::new(&app, "main")
            .inner_size(1220.0, 820.0)
            .build()
            .expect("main mock window");
        let _main_wv = main_window
            .add_child(
                tauri::webview::WebviewBuilder::new(
                    "main",
                    tauri::WebviewUrl::App("index.html".into()),
                )
                .use_https_scheme(true),
                tauri::LogicalPosition::new(0.0, 0.0),
                tauri::LogicalSize::new(1220.0, 820.0),
            )
            .expect("main mock webview");
        let _local_wv = main_window
            .add_child(
                tauri::webview::WebviewBuilder::new(
                    super::LOCAL_WORKSPACE_WINDOW_LABEL,
                    tauri::WebviewUrl::External("http://127.0.0.1:4321".parse().unwrap()),
                ),
                tauri::LogicalPosition::new(48.0, 0.0),
                tauri::LogicalSize::new(1172.0, 820.0),
            )
            .expect("local workspace mock webview");

        state.workspace_policies.lock().unwrap().insert(
            super::LOCAL_WORKSPACE_WINDOW_LABEL.to_string(),
            Arc::new(Mutex::new(crate::ipc_policy::WorkspaceNavigationPolicy::new(
                "http://127.0.0.1:4321".parse().unwrap(),
                None,
                None,
                None,
                false,
            ))),
        );
        state.active_webview_sessions.lock().unwrap().insert(
            super::LOCAL_WORKSPACE_WINDOW_LABEL.to_string(),
            "sess-1".to_string(),
        );
        state.active_handoff_verifiers.lock().unwrap().insert(
            super::LOCAL_WORKSPACE_WINDOW_LABEL.to_string(),
            crate::keychain::SecretString::new("ver-1".to_string()),
        );
        state.local_runtime.lock().unwrap().node_running = true;

        assert!(!state.shutting_down.load(Ordering::SeqCst));
        state.shutting_down.store(true, Ordering::SeqCst);

        // Tray refresh and active-turns update must return early without blocking or panicking.
        super::refresh_tray_status(&state);
        super::handle_active_turns_update(app.handle(), &state, 3);

        // Sidecar events must be ignored while shutting down (no sync_state mutation, no webview close).
        super::handle_sidecar_event(
            app.handle(),
            &state,
            "sync_state",
            serde_json::json!({
                "workspaceId": "ws-1",
                "connected": true,
            }),
        );
        super::handle_sidecar_event(
            app.handle(),
            &state,
            "sidecar_exited",
            serde_json::json!({ "generation": 1 }),
        );
        super::handle_sidecar_event(
            app.handle(),
            &state,
            "sidecar_status",
            serde_json::json!({ "status": "stopped", "generation": 1 }),
        );

        assert!(
            state.sync_states.lock().unwrap().is_empty(),
            "handle_sidecar_event must ignore sync_state while shutting down"
        );
        assert!(
            state.local_runtime.lock().unwrap().node_running,
            "handle_sidecar_event must skip sidecar_exited/stopped handlers while shutting down"
        );
        assert!(
            app.get_webview(super::LOCAL_WORKSPACE_WINDOW_LABEL).is_some(),
            "handle_sidecar_event must not close child webview while shutting down"
        );

        // Explicit close_workspace_child_webview cleans in-memory tracking maps while skipping
        // AppKit/WebView clear_all_browsing_data/close calls during shutdown.
        super::close_workspace_child_webview(
            app.handle(),
            &state,
            super::LOCAL_WORKSPACE_WINDOW_LABEL,
            true,
        );
        assert!(state.workspace_policies.lock().unwrap().is_empty());
        assert!(state.active_webview_sessions.lock().unwrap().is_empty());
        assert!(state.active_handoff_verifiers.lock().unwrap().is_empty());
        assert!(
            app.get_webview(super::LOCAL_WORKSPACE_WINDOW_LABEL).is_some(),
            "webview close must be skipped while shutting down"
        );

        // Once shutting_down is false, normal behavior applies.
        state.shutting_down.store(false, Ordering::SeqCst);
        super::handle_sidecar_event(
            app.handle(),
            &state,
            "sync_state",
            serde_json::json!({
                "workspaceId": "ws-1",
                "connected": true,
            }),
        );
        assert!(state.sync_states.lock().unwrap().contains_key("ws-1"));
        super::close_workspace_child_webview(
            app.handle(),
            &state,
            super::LOCAL_WORKSPACE_WINDOW_LABEL,
            true,
        );
        assert!(app.get_webview(super::LOCAL_WORKSPACE_WINDOW_LABEL).is_none());

        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_local_mode_inner_skips_rpc_when_local_mode_inactive_and_sends_when_active() {
        use std::sync::atomic::Ordering;

        assert_eq!(
            super::stop_local_workspace_rpc_timeout(false),
            Duration::from_secs(15)
        );
        assert_eq!(
            super::stop_local_workspace_rpc_timeout(true),
            Duration::from_secs(3)
        );

        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let temp_root = std::env::temp_dir().join(format!(
            "oe-stop-local-rpc-test-{}",
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_root).unwrap();
        let script = temp_root.join("mock-sidecar.mjs");
        let methods_log = temp_root.join("methods.log");
        std::fs::write(
            &script,
            format!(
                r#"
import fs from "node:fs";
import readline from "node:readline";
process.stdout.write(JSON.stringify({{ type: "ready", protocolVersion: 1, pid: process.pid, capabilities: [] }}) + "\n");
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  const msg = JSON.parse(line);
  fs.appendFileSync({log_path}, msg.method + "\n");
  if (msg.method === "shutdown") {{
    process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
    process.exit(0);
  }}
  process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
}});
"#,
                log_path = serde_json::to_string(&methods_log.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();

        let events: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let events_cb = Arc::clone(&events);
        let state = Arc::new(AppState {
            config: Mutex::new(DesktopConfig::default()),
            sync_states: Mutex::new(HashMap::new()),
            local_runtime: Mutex::new(LocalRuntimeState::default()),
            local_mode_lock: tokio::sync::Mutex::new(()),
            token_store: Arc::new(InMemoryTokenStore::default()),
            sidecar: SidecarSupervisor::new(
                script,
                Arc::new(move |ev, _| {
                    events_cb.lock().unwrap().push(ev);
                }),
            ),
            pg_supervisor: PgSupervisor::new(temp_root.join("data"), None),
            keep_awake: KeepAwakeManager::default(),
            instance_lock: Mutex::new(None),
            config_path: temp_root.join("paired-desktop.json"),
            config_load_error: None,
            resource_dir: None,
            explicit_quit: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            migration_in_flight: AtomicBool::new(false),
            update_in_flight: AtomicBool::new(false),
            tray_available: AtomicBool::new(false),
            notification_cooldowns: Mutex::new(HashMap::new()),
            attention_count: AtomicUsize::new(0),
            tray_handles: Mutex::new(None),
            oauth_flow: Mutex::new(None),
            workspace_policies: Mutex::new(HashMap::new()),
            active_webview_sessions: Mutex::new(HashMap::new()),
            pending_handoffs: Mutex::new(HashMap::new()),
            active_handoff_verifiers: Arc::new(Mutex::new(HashMap::new())),
        });

        // Start sidecar in Paired Cloud Mode (Local Mode NOT active).
        state
            .sidecar
            .send_command("probe_clis", serde_json::json!({}))
            .await
            .unwrap();
        assert!(state.sidecar.is_running().await);
        assert!(!super::is_local_mode_active(&state));

        super::stop_local_mode_inner::<tauri::test::MockRuntime>(None, &state)
            .await
            .unwrap();
        let after_inactive_stop = std::fs::read_to_string(&methods_log).unwrap_or_default();
        assert_eq!(
            after_inactive_stop
                .lines()
                .filter(|l| *l == "stop_local_workspace")
                .count(),
            0,
            "stop_local_mode_inner must skip stop_local_workspace RPC when local mode is inactive; log: {after_inactive_stop}"
        );

        // When Local Mode IS active, stop_local_mode_inner sends stop_local_workspace once and clears state.
        state.local_runtime.lock().unwrap().node_running = true;
        assert!(super::is_local_mode_active(&state));
        super::stop_local_mode_inner::<tauri::test::MockRuntime>(None, &state)
            .await
            .unwrap();
        assert!(!super::is_local_mode_active(&state));
        let after_active_stop = std::fs::read_to_string(&methods_log).unwrap_or_default();
        assert_eq!(
            after_active_stop
                .lines()
                .filter(|l| *l == "stop_local_workspace")
                .count(),
            1,
            "stop_local_mode_inner must send stop_local_workspace when local mode is active; log: {after_active_stop}"
        );

        // shutdown_all_services sets shutting_down, skips stop_local_workspace when inactive,
        // and shuts down sidecar without emitting stopped/exited events.
        events.lock().unwrap().clear();
        super::shutdown_all_services(&state).await;
        assert!(state.shutting_down.load(Ordering::SeqCst));
        assert!(!state.sidecar.is_running().await);

        let after_shutdown = std::fs::read_to_string(&methods_log).unwrap_or_default();
        assert_eq!(
            after_shutdown
                .lines()
                .filter(|l| *l == "stop_local_workspace")
                .count(),
            1,
            "shutdown_all_services must not send extra stop_local_workspace when local mode is inactive; log: {after_shutdown}"
        );
        assert_eq!(
            after_shutdown.lines().filter(|l| *l == "shutdown").count(),
            1,
            "shutdown_all_services must send shutdown RPC; log: {after_shutdown}"
        );
        assert!(
            events.lock().unwrap().is_empty(),
            "shutdown_all_services must not emit sidecar events after shutdown begins: {:?}",
            *events.lock().unwrap()
        );

        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_all_services_handles_uninitialized_sidecar_and_prevents_start_local_mode() {
        use std::sync::atomic::Ordering;

        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let temp_root = std::env::temp_dir().join(format!(
            "oe-shutdown-uninit-local-test-{}",
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_root).unwrap();
        let script = temp_root.join("uninit-sidecar.mjs");
        let methods_log = temp_root.join("methods.log");
        std::fs::write(
            &script,
            format!(
                r#"
import fs from "node:fs";
import readline from "node:readline";
process.stdout.write(JSON.stringify({{ type: "ready", protocolVersion: 1, pid: process.pid, capabilities: [] }}) + "\n");
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  const msg = JSON.parse(line);
  fs.appendFileSync({log_path}, msg.method + "\n");
  // Hang initialize so sidecar stays uninitialized.
}});
"#,
                log_path = serde_json::to_string(&methods_log.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();

        let state = Arc::new(AppState {
            config: Mutex::new(DesktopConfig::default()),
            sync_states: Mutex::new(HashMap::new()),
            local_runtime: Mutex::new(LocalRuntimeState {
                node_running: true,
                local_origin: Some("http://127.0.0.1:4321".to_string()),
                mcp_url: Some("http://127.0.0.1:4321/api/mcp".to_string()),
                external_database_url: None,
                session_id: None,
            }),
            local_mode_lock: tokio::sync::Mutex::new(()),
            token_store: Arc::new(InMemoryTokenStore::default()),
            sidecar: SidecarSupervisor::new(script, Arc::new(|_, _| {})),
            pg_supervisor: PgSupervisor::new(temp_root.join("data"), None),
            keep_awake: KeepAwakeManager::default(),
            instance_lock: Mutex::new(None),
            config_path: temp_root.join("paired-desktop.json"),
            config_load_error: None,
            resource_dir: None,
            explicit_quit: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            migration_in_flight: AtomicBool::new(false),
            update_in_flight: AtomicBool::new(false),
            tray_available: AtomicBool::new(false),
            notification_cooldowns: Mutex::new(HashMap::new()),
            attention_count: AtomicUsize::new(0),
            tray_handles: Mutex::new(None),
            oauth_flow: Mutex::new(None),
            workspace_policies: Mutex::new(HashMap::new()),
            active_webview_sessions: Mutex::new(HashMap::new()),
            pending_handoffs: Mutex::new(HashMap::new()),
            active_handoff_verifiers: Arc::new(Mutex::new(HashMap::new())),
        });

        // Start sidecar initialization in background so process is spawned but uninitialized.
        let init_state = Arc::clone(&state);
        let start_handle = tokio::spawn(async move {
            init_state
                .sidecar
                .send_command("probe_clis", serde_json::json!({}))
                .await
        });
        let wait_deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < wait_deadline && !state.sidecar.is_running().await {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(state.sidecar.is_running().await);
        assert!(super::is_local_mode_active(&state));

        let started = Instant::now();
        super::shutdown_all_services(&state).await;
        assert!(started.elapsed() < Duration::from_secs(4));
        assert!(state.shutting_down.load(Ordering::SeqCst));
        assert!(!state.sidecar.is_running().await);
        assert!(!super::is_local_mode_active(&state));
        assert!(start_handle.await.unwrap().is_err());

        let logged = std::fs::read_to_string(&methods_log).unwrap_or_default();
        assert!(
            !logged.lines().any(|l| l == "stop_local_workspace" || l == "shutdown"),
            "shutdown with uninitialized sidecar must skip stop_local_workspace & shutdown RPCs; log: {logged}"
        );

        // start_local_mode_inner must refuse to start once shutting_down is true.
        let start_err = super::start_local_mode_inner(&state, None)
            .await
            .unwrap_err();
        assert!(start_err.contains("shutting down"));
        assert!(!super::is_local_mode_active(&state));

        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_all_services_still_kills_sidecar_when_pg_stop_stalls() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::{Command, Stdio};

        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let temp_root = std::env::temp_dir().join(format!(
            "oe-shutdown-pg-stall-test-{}",
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let data_dir = temp_root.join("data");
        let cluster_dir = data_dir.join("pg17").join("cluster");
        std::fs::create_dir_all(&cluster_dir).unwrap();
        std::fs::write(cluster_dir.join("PG_VERSION"), "17\n").unwrap();

        // Spawn a real detached postgres process with `-D <cluster_dir>` as fake postmaster.
        let fake_postgres = temp_root.join("postgres");
        let fake_postgres_src = temp_root.join("fake_postgres.c");
        std::fs::write(
            &fake_postgres_src,
            "#include <unistd.h>\nint main(void) { for (;;) sleep(1); return 0; }\n",
        )
        .unwrap();
        let cc_bin = std::env::var("CC").unwrap_or_else(|_| "cc".to_string());
        let cc_status = Command::new(&cc_bin)
            .args([
                "-o",
                fake_postgres.to_str().unwrap(),
                fake_postgres_src.to_str().unwrap(),
            ])
            .status()
            .expect("C compiler (`cc`) must execute to build mock postgres binary");
        assert!(cc_status.success(), "cc failed: {cc_status}");
        let pid_out = Command::new("/bin/sh")
            .args([
                "-c",
                "\"$1\" -D \"$2\" 30 >/dev/null 2>&1 & echo $!",
                "sh",
                fake_postgres.to_str().unwrap(),
                cluster_dir.to_str().unwrap(),
            ])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .unwrap();
        let postmaster_pid: u32 = String::from_utf8_lossy(&pid_out.stdout)
            .trim()
            .parse()
            .expect("detached postgres-named sleep pid");
        std::fs::write(
            cluster_dir.join("postmaster.pid"),
            format!("{postmaster_pid}\n{}\n", cluster_dir.display()),
        )
        .unwrap();

        let hanging_pg_ctl = temp_root.join("hanging-pg_ctl");
        std::fs::write(
            &hanging_pg_ctl,
            "#!/bin/sh\n\
             case \"$*\" in\n\
               *\" status\"*) exit 0 ;;\n\
               *\" stop\"*) sleep 30 ;;\n\
             esac\n\
             exit 0\n",
        )
        .unwrap();
        std::fs::set_permissions(&hanging_pg_ctl, std::fs::Permissions::from_mode(0o755)).unwrap();

        let res_dir = temp_root.join("resources");
        let bin_dir = res_dir.join("postgres").join("17").join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        for name in crate::binary_resolver::REQUIRED_PG_BINARIES {
            let p = bin_dir.join(crate::binary_resolver::exe_name(name));
            let body = match *name {
                "pg_ctl" => "#!/bin/sh\n\
                    if [ \"$1\" = \"--version\" ]; then echo \"pg_ctl (PostgreSQL) 17.4\"; exit 0; fi\n\
                    case \"$*\" in\n\
                      *\" status\"*) exit 0 ;;\n\
                      *\" stop\"*) sleep 30 ;;\n\
                    esac\n\
                    exit 0\n",
                "psql" => "#!/bin/sh\necho \"1\"\nexit 0\n",
                _ => "#!/bin/sh\nexit 0\n",
            };
            std::fs::write(&p, body).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let sidecar_script = temp_root.join("sidecar.mjs");
        let sidecar_pid_file = temp_root.join("sidecar.pid");
        std::fs::write(
            &sidecar_script,
            format!(
                r#"
import fs from "node:fs";
import readline from "node:readline";
fs.writeFileSync({pid_path}, String(process.pid));
process.stdout.write(JSON.stringify({{ type: "ready", protocolVersion: 1, pid: process.pid, capabilities: [] }}) + "\n");
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  const msg = JSON.parse(line);
  if (msg.method === "shutdown") {{
    process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
    process.exit(0);
  }}
  process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
}});
"#,
                pid_path = serde_json::to_string(&sidecar_pid_file.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();

        let store = Arc::new(InMemoryTokenStore::default());
        crate::keychain::ensure_local_secrets(store.as_ref()).unwrap();
        let pg_sup = PgSupervisor::new(data_dir, Some(res_dir));
        let _started_pg = pg_sup.start_pg17(store.as_ref()).unwrap();
        // Replace with hanging pg_ctl + real postmaster pidfile after start_pg17 succeeds.
        std::fs::write(
            cluster_dir.join("postmaster.pid"),
            format!("{postmaster_pid}\n{}\n", cluster_dir.display()),
        )
        .unwrap();
        std::fs::copy(&hanging_pg_ctl, bin_dir.join("pg_ctl")).unwrap();

        let state = Arc::new(AppState {
            config: Mutex::new(DesktopConfig::default()),
            sync_states: Mutex::new(HashMap::new()),
            local_runtime: Mutex::new(LocalRuntimeState {
                node_running: true,
                local_origin: Some("http://127.0.0.1:4321".to_string()),
                mcp_url: Some("http://127.0.0.1:4321/api/mcp".to_string()),
                external_database_url: None,
                session_id: None,
            }),
            local_mode_lock: tokio::sync::Mutex::new(()),
            token_store: store,
            sidecar: SidecarSupervisor::new(sidecar_script, Arc::new(|_, _| {})),
            pg_supervisor: pg_sup,
            keep_awake: KeepAwakeManager::default(),
            instance_lock: Mutex::new(None),
            config_path: temp_root.join("paired-desktop.json"),
            config_load_error: None,
            resource_dir: None,
            explicit_quit: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            migration_in_flight: AtomicBool::new(false),
            update_in_flight: AtomicBool::new(false),
            tray_available: AtomicBool::new(false),
            notification_cooldowns: Mutex::new(HashMap::new()),
            attention_count: AtomicUsize::new(0),
            tray_handles: Mutex::new(None),
            oauth_flow: Mutex::new(None),
            workspace_policies: Mutex::new(HashMap::new()),
            active_webview_sessions: Mutex::new(HashMap::new()),
            pending_handoffs: Mutex::new(HashMap::new()),
            active_handoff_verifiers: Arc::new(Mutex::new(HashMap::new())),
        });

        state
            .sidecar
            .send_command("probe_clis", serde_json::json!({}))
            .await
            .unwrap();
        assert!(state.sidecar.is_running().await);
        let sidecar_pid: u32 = std::fs::read_to_string(&sidecar_pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();

        let started = Instant::now();
        super::shutdown_all_services(&state).await;
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_secs(8),
            "shutdown_all_services took too long with stalling pg_ctl: {elapsed:?}"
        );
        assert!(!state.sidecar.is_running().await);
        assert!(!super::is_local_mode_active(&state));
        // Confirm both sidecar and postmaster pids were killed by shutdown_all_services at OS level.
        #[cfg(unix)]
        {
            unsafe extern "C" {
                fn kill(pid: std::ffi::c_int, sig: std::ffi::c_int) -> std::ffi::c_int;
            }
            // SAFETY: kill(pid, 0) only probes existence.
            assert_ne!(unsafe { kill(sidecar_pid as i32, 0) }, 0);
            assert_ne!(unsafe { kill(postmaster_pid as i32, 0) }, 0);
        }

        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn load_config_checked_and_atomic_save_config_preserve_corrupt_files() {
        use crate::keychain::SecretStorageBackendKind;

        let base = std::env::temp_dir().join(format!(
            "oe-config-durability-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&base).unwrap();
        let cfg_path = base.join("paired-desktop.json");

        // Missing file -> Ok(None)
        assert!(super::load_config_checked(&cfg_path).unwrap().is_none());

        // Atomic save + round-trip of installation ID and backend pin
        let original_id = crate::keychain::generate_installation_id().unwrap();
        let cfg = DesktopConfig {
            local_installation_id: Some(original_id.clone()),
            secret_storage_backend: Some(SecretStorageBackendKind::OsKeychain),
            ..DesktopConfig::default()
        };
        super::save_config(&cfg_path, &cfg).unwrap();
        let loaded = super::load_config_checked(&cfg_path)
            .unwrap()
            .expect("saved config should load");
        assert_eq!(loaded.local_installation_id.as_deref(), Some(original_id.as_str()));
        assert_eq!(
            loaded.secret_storage_backend,
            Some(SecretStorageBackendKind::OsKeychain)
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Corrupt JSON -> Err (never silently defaulted)
        std::fs::write(&cfg_path, "{broken json").unwrap();
        let err = super::load_config_checked(&cfg_path).unwrap_err();
        assert!(err.contains("Corrupted desktop config"));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolve_startup_local_installation_id_defers_on_prior_evidence_and_adopts_vault_id() {
        use crate::keychain::{
            LOCAL_INSTALLATION_ID_KEY, SecretStorageBackendKind, SecretStorageState, TokenStore,
            UnavailableTokenStore, generate_installation_id, is_valid_installation_id,
        };

        let base = std::env::temp_dir().join(format!(
            "oe-resolve-install-id-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let fresh_data = base.join("fresh-data");
        let fresh_app = base.join("fresh-app");
        std::fs::create_dir_all(&fresh_data).unwrap();
        std::fs::create_dir_all(&fresh_app).unwrap();

        // 1. Fresh install with available store mints a valid UUID
        let store = InMemoryTokenStore::with_backend(SecretStorageBackendKind::LocalFile);
        let mut cfg = DesktopConfig::default();
        assert!(super::resolve_startup_local_installation_id(
            &mut cfg,
            &store,
            &fresh_data,
            &fresh_app
        ));
        let minted = cfg.local_installation_id.clone().expect("minted UUID");
        assert!(is_valid_installation_id(&minted));

        // 2. Subsequent startup preserves existing valid ID without modifying config
        assert!(!super::resolve_startup_local_installation_id(
            &mut cfg,
            &store,
            &fresh_data,
            &fresh_app
        ));
        assert_eq!(cfg.local_installation_id.as_deref(), Some(minted.as_str()));

        // 3. Valid ID present in active vault is adopted into config even if cluster exists
        let vault_id = generate_installation_id().unwrap();
        store.set_token(LOCAL_INSTALLATION_ID_KEY, &vault_id).unwrap();
        let pg_dir = base.join("existing-pg");
        std::fs::create_dir_all(pg_dir.join("pg17").join("cluster")).unwrap();
        std::fs::write(pg_dir.join("pg17").join("cluster").join("PG_VERSION"), "17\n").unwrap();
        let mut cfg_adopt = DesktopConfig::default();
        assert!(super::resolve_startup_local_installation_id(
            &mut cfg_adopt,
            &store,
            &pg_dir,
            &fresh_app
        ));
        assert_eq!(
            cfg_adopt.local_installation_id.as_deref(),
            Some(vault_id.as_str())
        );

        // 4. Existing PG cluster with empty store MUST defer minting (None) to avoid orphaning
        let empty_store = InMemoryTokenStore::with_backend(SecretStorageBackendKind::LocalFile);
        let mut cfg_pg_defer = DesktopConfig::default();
        assert!(!super::resolve_startup_local_installation_id(
            &mut cfg_pg_defer,
            &empty_store,
            &pg_dir,
            &fresh_app
        ));
        assert_eq!(cfg_pg_defer.local_installation_id, None);

        // 5. Existing threads.db with empty store MUST also defer minting
        let threads_app = base.join("threads-app");
        std::fs::create_dir_all(&threads_app).unwrap();
        std::fs::write(threads_app.join("threads.db"), "sqlite").unwrap();
        let mut cfg_threads_defer = DesktopConfig::default();
        assert!(!super::resolve_startup_local_installation_id(
            &mut cfg_threads_defer,
            &empty_store,
            &fresh_data,
            &threads_app
        ));
        assert_eq!(cfg_threads_defer.local_installation_id, None);

        // 6. Unavailable token store defers minting even on fresh directories
        let unavail = UnavailableTokenStore::new(
            SecretStorageBackendKind::OsKeychain,
            SecretStorageState::RecoveryRequired,
            "pinned".to_string(),
        );
        let mut cfg_unavail = DesktopConfig::default();
        assert!(!super::resolve_startup_local_installation_id(
            &mut cfg_unavail,
            &unavail,
            &fresh_data,
            &fresh_app
        ));
        assert_eq!(cfg_unavail.local_installation_id, None);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn local_mode_status_reports_backend_and_recovery_required_states() {
        use crate::keychain::{
            SecretStorageBackendKind, SecretStorageState, UnavailableTokenStore,
            generate_installation_id,
        };

        let base = std::env::temp_dir().join(format!(
            "oe-status-states-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&base).unwrap();

        // 1. Fresh empty store -> Empty
        let state = create_test_app_state(&base);
        let st_empty = build_local_mode_status(&state);
        assert_eq!(st_empty.secret_storage_backend, SecretStorageBackendKind::LocalFile);
        assert_eq!(st_empty.secret_storage_state, SecretStorageState::Empty);
        assert!(!st_empty.initialized);
        assert!(!st_empty.has_local_keys);

        // 2. Existing PG16 cluster without keys -> initialized=true, RecoveryRequired
        let pg16_dir = base.join("data").join("pg16").join("cluster");
        std::fs::create_dir_all(&pg16_dir).unwrap();
        std::fs::write(pg16_dir.join("PG_VERSION"), "16\n").unwrap();
        let st_recovery = build_local_mode_status(&state);
        assert!(st_recovery.initialized);
        assert!(!st_recovery.has_local_keys);
        assert_eq!(st_recovery.secret_storage_state, SecretStorageState::RecoveryRequired);
        assert!(st_recovery.secret_storage_message.is_some());

        // 3. Keys present but missing installation ID on initialized cluster -> still RecoveryRequired
        ensure_local_secrets(state.token_store.as_ref()).unwrap();
        let st_missing_id = build_local_mode_status(&state);
        assert!(st_missing_id.has_local_keys);
        assert_eq!(st_missing_id.secret_storage_state, SecretStorageState::RecoveryRequired);

        // 4. Both keys and valid installation ID -> Ready
        state.config.lock().unwrap().local_installation_id =
            Some(generate_installation_id().unwrap());
        let st_ready = build_local_mode_status(&state);
        assert_eq!(st_ready.secret_storage_state, SecretStorageState::Ready);
        assert!(st_ready.secret_storage_message.is_none());

        // 5. UnavailableTokenStore propagates its backend + state + error
        let unavail_state = Arc::new(AppState {
            config: Mutex::new(DesktopConfig::default()),
            sync_states: Mutex::new(HashMap::new()),
            local_runtime: Mutex::new(LocalRuntimeState::default()),
            local_mode_lock: tokio::sync::Mutex::new(()),
            token_store: Arc::new(UnavailableTokenStore::new(
                SecretStorageBackendKind::DataProtectionKeychain,
                SecretStorageState::RecoveryRequired,
                "entitlement missing".to_string(),
            )),
            sidecar: SidecarSupervisor::new(PathBuf::from("sidecar/index.ts"), Arc::new(|_, _| {})),
            pg_supervisor: PgSupervisor::new(base.join("empty-data"), None),
            keep_awake: KeepAwakeManager::default(),
            instance_lock: Mutex::new(None),
            config_path: base.join("paired-desktop.json"),
            config_load_error: None,
            resource_dir: None,
            explicit_quit: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            migration_in_flight: AtomicBool::new(false),
            update_in_flight: AtomicBool::new(false),
            tray_available: AtomicBool::new(false),
            notification_cooldowns: Mutex::new(HashMap::new()),
            attention_count: AtomicUsize::new(0),
            tray_handles: Mutex::new(None),
            oauth_flow: Mutex::new(None),
            workspace_policies: Mutex::new(HashMap::new()),
            active_webview_sessions: Mutex::new(HashMap::new()),
            pending_handoffs: Mutex::new(HashMap::new()),
            active_handoff_verifiers: Arc::new(Mutex::new(HashMap::new())),
        });
        let st_unavail = build_local_mode_status(&unavail_state);
        assert_eq!(
            st_unavail.secret_storage_backend,
            SecretStorageBackendKind::DataProtectionKeychain
        );
        assert_eq!(st_unavail.secret_storage_state, SecretStorageState::RecoveryRequired);
        assert_eq!(
            st_unavail.secret_storage_message.as_deref(),
            Some("entitlement missing")
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn desktop_reset_secret_storage_recovery_requires_confirm_clears_pin_and_preserves_pg() {
        use crate::keychain::{SecretStorageBackendKind, is_valid_installation_id};

        let base = std::env::temp_dir().join(format!(
            "oe-reset-recovery-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&base).unwrap();

        struct TestWebview(tauri::Webview<tauri::test::MockRuntime>);
        impl AsRef<tauri::Webview<tauri::test::MockRuntime>> for TestWebview {
            fn as_ref(&self) -> &tauri::Webview<tauri::test::MockRuntime> {
                &self.0
            }
        }

        let state = create_test_app_state(&base);
        state.config.lock().unwrap().secret_storage_backend =
            Some(SecretStorageBackendKind::OsKeychain);
        let app = build_mock_cockpit_app(Arc::clone(&state));
        let main_window = tauri::window::WindowBuilder::new(&app, "main")
            .inner_size(1220.0, 820.0)
            .build()
            .unwrap();
        let main_wv = TestWebview(
            main_window
                .add_child(
                    tauri::webview::WebviewBuilder::new(
                        "main",
                        tauri::WebviewUrl::App("index.html".into()),
                    )
                    .use_https_scheme(true),
                    tauri::LogicalPosition::new(0.0, 0.0),
                    tauri::LogicalSize::new(1220.0, 820.0),
                )
                .unwrap(),
        );
        let local_ipc_url: url::Url = if cfg!(any(windows, target_os = "android")) {
            "https://tauri.localhost"
        } else {
            "tauri://localhost"
        }
        .parse()
        .unwrap();

        // confirm=false must be rejected
        let rejected = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_reset_secret_storage_recovery".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url.clone(),
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({ "confirm": false })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        assert!(rejected.is_err());

        // confirm=true on absent cluster clears pin AND mints a valid local_installation_id
        let ok = tauri::test::get_ipc_response(
            &main_wv,
            tauri::webview::InvokeRequest {
                cmd: "desktop_reset_secret_storage_recovery".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: local_ipc_url,
                body: tauri::ipc::InvokeBody::Json(serde_json::json!({ "confirm": true })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .expect("confirmed recovery reset should succeed");
        let parsed = ok
            .deserialize::<super::SecretStorageRecoveryResetResult>()
            .unwrap();
        assert!(parsed.ok);
        assert!(!parsed.relaunch_required);

        let saved = super::load_config(&state.config_path);
        assert_eq!(saved.secret_storage_backend, None);
        assert!(
            saved
                .local_installation_id
                .as_deref()
                .is_some_and(is_valid_installation_id)
        );

        let _ = std::fs::remove_dir_all(&base);
    }
}
