use crate::binary_resolver::{PgBinarySet, resolve_pg_binaries};
use crate::keychain::{
    LocalSecrets, SecretString, TokenStore, ensure_local_secrets, get_local_secrets, wipe_string,
};
use crate::pg_upgrade;
use serde::{Deserialize, Serialize};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const PG_DEFAULT_ROLE: &str = "owneverything";
pub const PG_DEFAULT_DB: &str = "owneverything";
pub const PG_TARGET_MAJOR: u32 = 17;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClusterMarker {
    pub pg_major: u32,
    pub port: u16,
    pub db_name: String,
    pub role: String,
    pub organization_id: String,
    pub initialized_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalModeConfig {
    pub mode: String,
    #[serde(default)]
    pub preferred_web_port: Option<u16>,
}

impl Default for LocalModeConfig {
    fn default() -> Self {
        Self {
            mode: "paired".to_string(),
            preferred_web_port: None,
        }
    }
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopRunEventKind {
    WindowClose,
    ExitRequested,
    Exit,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopLifecycleAction {
    HideMainWindowAndKeepLocalAlive,
    ShutdownLocalAndSidecar,
    AllowDefaultExit,
    NoOp,
}

pub fn evaluate_run_event_policy(
    event: DesktopRunEventKind,
    keep_alive_in_tray: bool,
    explicit_quit: bool,
    tray_available: bool,
) -> DesktopLifecycleAction {
    match event {
        DesktopRunEventKind::WindowClose => {
            if keep_alive_in_tray && !explicit_quit && tray_available {
                DesktopLifecycleAction::HideMainWindowAndKeepLocalAlive
            } else {
                DesktopLifecycleAction::AllowDefaultExit
            }
        }
        DesktopRunEventKind::ExitRequested => DesktopLifecycleAction::AllowDefaultExit,
        DesktopRunEventKind::Exit => DesktopLifecycleAction::ShutdownLocalAndSidecar,
        DesktopRunEventKind::Other => DesktopLifecycleAction::NoOp,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PgClusterState {
    Absent,
    Initialized {
        has_target_pg17: bool,
        other_versions: Vec<String>,
    },
}

impl PgClusterState {
    pub fn is_initialized(&self) -> bool {
        matches!(self, Self::Initialized { .. })
    }
}

/// Authoritative, fallible inspection of PostgreSQL cluster state under `data_dir`.
/// Shared by startup, status reporting, and secret recovery so inaccessible directories
/// or non-target PG versions fail closed instead of silently regenerating keys.
pub fn inspect_pg_cluster_state(data_dir: &Path) -> Result<PgClusterState, String> {
    let target_version_file = pg_cluster_dir(data_dir, PG_TARGET_MAJOR).join("PG_VERSION");
    let has_target_pg17 = match fs::symlink_metadata(&target_version_file) {
        Ok(meta) => meta.file_type().is_file(),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(err) => {
            return Err(format!(
                "Unable to inspect PostgreSQL cluster at '{}': {err}",
                target_version_file.display()
            ));
        }
    };

    let mut other_versions = Vec::new();
    let entries = match fs::read_dir(data_dir) {
        Ok(rd) => rd,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return if has_target_pg17 {
                Ok(PgClusterState::Initialized {
                    has_target_pg17: true,
                    other_versions,
                })
            } else {
                Ok(PgClusterState::Absent)
            };
        }
        Err(err) => {
            return Err(format!(
                "Unable to inspect local PostgreSQL data directory '{}': {err}",
                data_dir.display()
            ));
        }
    };

    let target_dir_name = format!("pg{PG_TARGET_MAJOR}");
    for entry_res in entries {
        let entry = entry_res.map_err(|err| {
            format!(
                "Unable to read entry in local PostgreSQL data directory '{}': {err}",
                data_dir.display()
            )
        })?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with("pg") || name_str == target_dir_name {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|err| {
            format!(
                "Unable to inspect PostgreSQL directory '{}': {err}",
                path.display()
            )
        })?;
        if !meta.file_type().is_dir() {
            continue;
        }
        let ver_path = path.join("cluster").join("PG_VERSION");
        match fs::symlink_metadata(&ver_path) {
            Ok(ver_meta) if ver_meta.file_type().is_file() => {
                other_versions.push(name_str.to_string());
            }
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(format!(
                    "Unable to inspect PostgreSQL cluster version marker '{}': {err}",
                    ver_path.display()
                ));
            }
        }
    }
    other_versions.sort();

    if has_target_pg17 || !other_versions.is_empty() {
        Ok(PgClusterState::Initialized {
            has_target_pg17,
            other_versions,
        })
    } else {
        Ok(PgClusterState::Absent)
    }
}

#[allow(dead_code)]
pub fn has_initialized_pg_cluster(data_dir: &Path) -> bool {
    match inspect_pg_cluster_state(data_dir) {
        Ok(state) => state.is_initialized(),
        // Fail closed when data_dir cannot be inspected so callers never treat an
        // unreadable existing cluster as absent.
        Err(_) => true,
    }
}

/// Fails closed when an initialized cluster (`PG_VERSION`) already exists on disk
/// (or the data directory cannot be inspected) and any of the local secrets
/// (`local:pg17:password`, `local:auth_secret`, `local:agent_encryption_key`) is
/// missing or invalid.
pub fn resolve_or_initialize_local_secrets(
    data_dir: &Path,
    token_store: &dyn TokenStore,
) -> Result<LocalSecrets, String> {
    let cluster_state = inspect_pg_cluster_state(data_dir)?;
    if cluster_state.is_initialized() {
        let store_label = token_store.backend_kind().display_label();
        return get_local_secrets(token_store)?.ok_or_else(|| {
            format!(
                "Existing local PostgreSQL cluster found in '{}', but local secrets are missing or incomplete in {store_label}; refusing to regenerate keys to prevent data loss. Import existing Keychain secrets or restore your vault before starting Local Mode.",
                data_dir.display()
            )
        });
    }
    ensure_local_secrets(token_store)
}

pub fn resolve_data_dir() -> PathBuf {
    if let Ok(explicit) = env::var("OWNEVERYTHING_DESKTOP_DATA_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(home) = env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join(".owneverything").join("data");
        }
    }
    if let Ok(profile) = env::var("USERPROFILE") {
        let trimmed = profile.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join(".owneverything").join("data");
        }
    }
    env::temp_dir().join("owneverything-data")
}

pub fn pg_version_dir(data_dir: &Path, major: u32) -> PathBuf {
    data_dir.join(format!("pg{major}"))
}

pub fn pg_cluster_dir(data_dir: &Path, major: u32) -> PathBuf {
    pg_version_dir(data_dir, major).join("cluster")
}

pub fn pg_run_dir(data_dir: &Path, major: u32) -> PathBuf {
    pg_version_dir(data_dir, major).join("run")
}

pub fn cluster_marker_path(data_dir: &Path, major: u32) -> PathBuf {
    pg_version_dir(data_dir, major).join(".oe-cluster.json")
}

pub fn local_config_path(data_dir: &Path) -> PathBuf {
    data_dir.join("local-config.json")
}

pub fn load_local_config(data_dir: &Path) -> LocalModeConfig {
    let path = local_config_path(data_dir);
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        Err(_) => LocalModeConfig::default(),
    }
}

pub fn save_local_config(data_dir: &Path, cfg: &LocalModeConfig) -> Result<(), String> {
    ensure_dir_0700(data_dir)?;
    let path = local_config_path(data_dir);
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("Failed to serialize local-config.json: {e}"))?;
    fs::write(&path, json).map_err(|e| format!("Failed to write local-config.json: {e}"))?;
    set_file_0600(&path);
    Ok(())
}

pub fn ensure_dir_0700(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir)
        .map_err(|e| format!("Failed to create directory '{}': {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
            format!(
                "Failed to set 0700 permissions on '{}': {e}",
                dir.display()
            )
        })?;
    }
    Ok(())
}

#[allow(unused_variables)]
pub fn set_file_0600(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
}

/// Ephemeral `0600` password file deleted unconditionally via RAII Drop.
pub struct EphemeralPwFile {
    path: PathBuf,
}

impl EphemeralPwFile {
    pub fn create(parent_dir: &Path, password: &SecretString) -> Result<Self, String> {
        ensure_dir_0700(parent_dir)?;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = parent_dir.join(format!(".pwfile-{}-{nanos}", std::process::id()));

        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }

        let mut file = opts
            .open(&path)
            .map_err(|e| format!("Failed to create ephemeral pwfile: {e}"))?;
        file.write_all(password.expose().as_bytes())
            .and_then(|_| file.flush())
            .map_err(|e| {
                let _ = fs::remove_file(&path);
                format!("Failed to write ephemeral pwfile: {e}")
            })?;
        set_file_0600(&path);
        Ok(Self { path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for EphemeralPwFile {
    fn drop(&mut self) {
        if let Ok(meta) = fs::metadata(&self.path) {
            let len = meta.len() as usize;
            if len > 0
                && let Ok(mut f) = OpenOptions::new().write(true).open(&self.path)
            {
                let zeros = vec![0u8; len.min(4096)];
                let _ = f.write_all(&zeros);
                let _ = f.flush();
            }
        }
        let _ = fs::remove_file(&self.path);
    }
}

pub fn build_initdb_args(
    cluster_dir: &Path,
    pwfile_path: &Path,
    use_builtin_locale: bool,
) -> Vec<String> {
    let mut args = vec![
        "-D".to_string(),
        cluster_dir.to_string_lossy().into_owned(),
        format!("--username={PG_DEFAULT_ROLE}"),
        "--auth=scram-sha-256".to_string(),
        "--encoding=UTF8".to_string(),
    ];
    if use_builtin_locale {
        args.push("--locale-provider=builtin".to_string());
        args.push("--builtin-locale=C.UTF-8".to_string());
    } else {
        args.push("--no-locale".to_string());
    }
    args.push(format!("--pwfile={}", pwfile_path.display()));
    args
}

pub fn resolve_pg_locale_env(
    process_lc_all: Option<&str>,
    process_lang: Option<&str>,
) -> (String, String) {
    let lc_all = process_lc_all
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(|v| v.to_string())
        .unwrap_or_else(|| "C".to_string());
    let lang = process_lang
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(|v| v.to_string())
        .unwrap_or_else(|| "C.UTF-8".to_string());
    (lc_all, lang)
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(crate) fn pg_command(program: &Path) -> Command {
    let process_lc_all = env::var("LC_ALL").ok();
    let process_lang = env::var("LANG").ok();
    let (lc_all, lang) = resolve_pg_locale_env(process_lc_all.as_deref(), process_lang.as_deref());
    let mut cmd = Command::new(program);
    cmd.env("LC_ALL", lc_all).env("LANG", lang);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn build_postgresql_auto_conf(_run_dir: &Path) -> String {
    "# Managed by OwnEverything Desktop\n\
     listen_addresses = '127.0.0.1'\n\
     max_connections = 30\n\
     shared_buffers = '64MB'\n\
     wal_level = minimal\n\
     max_wal_senders = 0\n\
     fsync = on\n\
     unix_socket_directories = ''\n"
        .to_string()
}

pub fn build_pg_hba_conf() -> &'static str {
    "# Managed by OwnEverything Desktop — local scram-sha-256 only\n\
     local   all   all                 scram-sha-256\n\
     host    all   all   127.0.0.1/32  scram-sha-256\n"
}

pub fn init_cluster_with_bins(
    bins: &PgBinarySet,
    cluster_dir: &Path,
    run_dir: &Path,
    password: &SecretString,
) -> Result<(), String> {
    ensure_dir_0700(cluster_dir)?;
    ensure_dir_0700(run_dir)?;

    let pwfile = EphemeralPwFile::create(run_dir, password)?;
    let builtin_args = build_initdb_args(cluster_dir, pwfile.path(), true);
    let output = pg_command(&bins.initdb)
        .args(&builtin_args)
        .output()
        .map_err(|e| format!("Failed to invoke initdb: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let should_fallback = stderr.contains("locale-provider")
            || stderr.contains("builtin-locale")
            || stderr.contains("unrecognized option")
            || stderr.contains("invalid option");

        if should_fallback {
            // Clear partial files inside cluster_dir before fallback initdb.
            if cluster_dir.exists() {
                let _ = fs::remove_dir_all(cluster_dir);
                ensure_dir_0700(cluster_dir)?;
            }
            let fallback_args = build_initdb_args(cluster_dir, pwfile.path(), false);
            let fallback_out = pg_command(&bins.initdb)
                .args(&fallback_args)
                .output()
                .map_err(|e| format!("Failed to invoke initdb fallback: {e}"))?;
            if !fallback_out.status.success() {
                let fb_err = String::from_utf8_lossy(&fallback_out.stderr);
                return Err(format!("initdb failed: {}", fb_err.trim()));
            }
        } else {
            return Err(format!("initdb failed: {}", stderr.trim()));
        }
    }
    drop(pwfile);

    let auto_conf_path = cluster_dir.join("postgresql.auto.conf");
    fs::write(&auto_conf_path, build_postgresql_auto_conf(run_dir))
        .map_err(|e| format!("Failed to write postgresql.auto.conf: {e}"))?;
    set_file_0600(&auto_conf_path);

    let hba_path = cluster_dir.join("pg_hba.conf");
    fs::write(&hba_path, build_pg_hba_conf())
        .map_err(|e| format!("Failed to write pg_hba.conf: {e}"))?;
    set_file_0600(&hba_path);

    Ok(())
}

pub fn ensure_cluster_initialized(
    bins: &PgBinarySet,
    cluster_dir: &Path,
    run_dir: &Path,
    password: &SecretString,
) -> Result<(), String> {
    if cluster_dir.join("PG_VERSION").is_file() {
        ensure_dir_0700(cluster_dir)?;
        ensure_dir_0700(run_dir)?;
        // Enforce localhost-only and scram-sha-256 settings on existing cluster too.
        let auto_conf_path = cluster_dir.join("postgresql.auto.conf");
        fs::write(&auto_conf_path, build_postgresql_auto_conf(run_dir))
            .map_err(|e| format!("Failed to update postgresql.auto.conf: {e}"))?;
        set_file_0600(&auto_conf_path);

        let hba_path = cluster_dir.join("pg_hba.conf");
        fs::write(&hba_path, build_pg_hba_conf())
            .map_err(|e| format!("Failed to update pg_hba.conf: {e}"))?;
        set_file_0600(&hba_path);
        return Ok(());
    }
    init_cluster_with_bins(bins, cluster_dir, run_dir, password)
}

pub fn pick_free_localhost_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Failed to bind ephemeral localhost port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read ephemeral port: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

#[cfg(unix)]
unsafe extern "C" {
    fn kill(pid: std::ffi::c_int, sig: std::ffi::c_int) -> std::ffi::c_int;
    fn getuid() -> u32;
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn sysctl(
        name: *const std::ffi::c_int,
        namelen: std::ffi::c_uint,
        oldp: *mut std::ffi::c_void,
        oldlenp: *mut usize,
        newp: *const std::ffi::c_void,
        newlen: usize,
    ) -> std::ffi::c_int;
}

#[cfg(unix)]
fn is_unix_pid_alive(pid: u32) -> bool {
    if pid <= 1 || pid > i32::MAX as u32 {
        return false;
    }
    // SAFETY: `kill(pid, 0)` checks process existence without sending a signal.
    let rc = unsafe { kill(pid as std::ffi::c_int, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(1) // EPERM means alive
}

#[cfg(unix)]
fn send_unix_pid_signal(pid: u32, sig: std::ffi::c_int) -> bool {
    if pid <= 1 || pid > i32::MAX as u32 {
        return false;
    }
    // SAFETY: `pid` is validated to be > 1 and <= i32::MAX.
    unsafe { kill(pid as std::ffi::c_int, sig) == 0 }
}

#[cfg(unix)]
fn run_bounded_ps(args: &[&str], timeout: Duration) -> Option<std::process::Output> {
    use std::io::Read;
    use std::sync::mpsc;

    let mut child = Command::new("ps")
        .args(args)
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let stdout_rx = child.stdout.take().map(|mut pipe| {
        let (tx, rx) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            let _ = tx.send(buf);
        });
        rx
    });

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout = stdout_rx
                    .and_then(|rx| rx.recv_timeout(Duration::from_millis(50)).ok())
                    .unwrap_or_default();
                return Some(std::process::Output {
                    status,
                    stdout,
                    stderr: Vec::new(),
                });
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[cfg(unix)]
fn verify_postgres_pid_identity(pid: u32) -> bool {
    if pid <= 1 || pid > i32::MAX as u32 {
        return false;
    }
    let pid_str = pid.to_string();
    let Some(output) = run_bounded_ps(
        &["-ww", "-p", &pid_str, "-o", "uid=,comm="],
        Duration::from_millis(250),
    )
    else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let Some(line) = stdout.lines().find(|l| !l.trim().is_empty()) else {
        return false;
    };
    let mut parts = line.split_whitespace();
    let Some(uid_str) = parts.next() else {
        return false;
    };
    let Ok(proc_uid) = uid_str.parse::<u32>() else {
        return false;
    };
    // SAFETY: `getuid()` has no preconditions and is thread-safe.
    let my_uid = unsafe { getuid() };
    if proc_uid != my_uid {
        return false;
    }
    let comm_raw = parts.collect::<Vec<_>>().join(" ");
    let base = Path::new(comm_raw.trim())
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(comm_raw.trim())
        .to_ascii_lowercase();
    matches!(base.as_str(), "postgres" | "postmaster")
}

#[cfg(target_os = "macos")]
fn parse_macos_procargs2(buf: &[u8]) -> Option<Vec<String>> {
    if buf.len() < 4 {
        return None;
    }
    let argc = i32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]);
    if argc <= 0 || argc > 16_384 {
        return None;
    }
    let argc = argc as usize;

    // Skip `exec_path` (NUL-terminated) and any NUL alignment padding before `argv[0]`.
    let exec_end = buf[4..].iter().position(|&b| b == 0)?;
    let mut pos = 4 + exec_end + 1;
    while pos < buf.len() && buf[pos] == 0 {
        pos += 1;
    }
    if pos >= buf.len() {
        return None;
    }

    let mut argv = Vec::with_capacity(argc);
    for _ in 0..argc {
        if pos > buf.len() {
            return None;
        }
        let rel_end = buf[pos..].iter().position(|&b| b == 0)?;
        let token = String::from_utf8_lossy(&buf[pos..pos + rel_end]).into_owned();
        argv.push(token);
        pos += rel_end + 1;
    }
    Some(argv)
}

#[cfg(target_os = "macos")]
fn read_process_argv(pid: u32) -> Option<Vec<String>> {
    if pid <= 1 || pid > i32::MAX as u32 {
        return None;
    }
    const CTL_KERN: std::ffi::c_int = 1;
    const KERN_PROCARGS2: std::ffi::c_int = 49;
    let mib = [CTL_KERN, KERN_PROCARGS2, pid as std::ffi::c_int];

    let mut size: usize = 0;
    // SAFETY: Valid MIB pointer and null `oldp` queries required buffer byte length.
    let rc = unsafe {
        sysctl(
            mib.as_ptr(),
            mib.len() as std::ffi::c_uint,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null(),
            0,
        )
    };
    if rc != 0 || size < 4 {
        return None;
    }
    let cap = size.clamp(4096, 1024 * 1024);
    let mut buf = vec![0u8; cap];
    let mut actual = buf.len();
    // SAFETY: `buf` is valid for `actual` writable bytes and `mib` has length 3.
    let rc2 = unsafe {
        sysctl(
            mib.as_ptr(),
            mib.len() as std::ffi::c_uint,
            buf.as_mut_ptr().cast::<std::ffi::c_void>(),
            &mut actual,
            std::ptr::null(),
            0,
        )
    };
    if rc2 != 0 || actual < 4 {
        return None;
    }
    parse_macos_procargs2(&buf[..actual])
}

#[cfg(target_os = "linux")]
fn read_process_argv(pid: u32) -> Option<Vec<String>> {
    if pid <= 1 || pid > i32::MAX as u32 {
        return None;
    }
    let raw = fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    if raw.is_empty() {
        return None;
    }
    let mut parts: Vec<String> = raw
        .split(|&b| b == 0)
        .map(|s| String::from_utf8_lossy(s).into_owned())
        .collect();
    if parts.last().is_some_and(String::is_empty) {
        parts.pop();
    }
    (!parts.is_empty()).then_some(parts)
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn read_process_argv(_pid: u32) -> Option<Vec<String>> {
    None
}

#[cfg(unix)]
fn path_token_matches_cluster_dir(token: &str, raw_dir: &Path, canon_dir: Option<&Path>) -> bool {
    if token.is_empty() {
        return false;
    }
    let token_path = Path::new(token);
    if token_path == raw_dir {
        return true;
    }
    if let Some(canon) = canon_dir {
        if token_path == canon {
            return true;
        }
        if let Ok(token_canon) = fs::canonicalize(token_path)
            && token_canon == canon
        {
            return true;
        }
    }
    false
}

#[cfg(unix)]
fn argv_matches_cluster_data_dir(argv: &[String], raw_dir: &Path, canon_dir: Option<&Path>) -> bool {
    let mut i = 1;
    while i < argv.len() {
        let arg = &argv[i];
        if arg == "-D" || arg == "--data-dir" {
            if let Some(val) = argv.get(i + 1)
                && path_token_matches_cluster_dir(val, raw_dir, canon_dir)
            {
                return true;
            }
            i += 2;
        } else if let Some(val) = arg.strip_prefix("--data-dir=") {
            if path_token_matches_cluster_dir(val, raw_dir, canon_dir) {
                return true;
            }
            i += 1;
        } else if let Some(val) = arg.strip_prefix("-D")
            && !val.is_empty()
        {
            if path_token_matches_cluster_dir(val, raw_dir, canon_dir) {
                return true;
            }
            i += 1;
        } else {
            i += 1;
        }
    }
    false
}

#[cfg(unix)]
fn find_detached_postgres_pids_for_cluster(cluster_dir: &Path) -> Vec<u32> {
    // SAFETY: `getuid()` has no preconditions and is thread-safe.
    let my_uid = unsafe { getuid() };
    let uid_str = my_uid.to_string();
    let Some(output) = run_bounded_ps(
        &["-ww", "-u", &uid_str, "-o", "pid=,comm="],
        Duration::from_millis(250),
    )
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }

    let canon_dir = fs::canonicalize(cluster_dir).ok();
    let self_pid = std::process::id();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut pids = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() {
            continue;
        }
        let Some(ws_idx) = trimmed.find(char::is_whitespace) else {
            continue;
        };
        let Ok(pid) = trimmed[..ws_idx].parse::<u32>() else {
            continue;
        };
        if pid <= 1 || pid > i32::MAX as u32 || pid == self_pid {
            continue;
        }
        let comm_raw = trimmed[ws_idx..].trim();
        let base = Path::new(comm_raw)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(comm_raw)
            .to_ascii_lowercase();
        if !matches!(base.as_str(), "postgres" | "postmaster") {
            continue;
        }
        let Some(argv) = read_process_argv(pid) else {
            continue;
        };
        if argv_matches_cluster_data_dir(&argv, cluster_dir, canon_dir.as_deref())
            && verify_postgres_pid_identity(pid)
        {
            pids.push(pid);
        }
    }
    pids
}

pub(crate) fn force_kill_detached_postgres_for_cluster(
    cluster_dir: &Path,
    grace: Duration,
) -> bool {
    #[cfg(unix)]
    {
        let pids = find_detached_postgres_pids_for_cluster(cluster_dir);
        if pids.is_empty() {
            return false;
        }
        if !grace.is_zero() {
            for &pid in &pids {
                let _ = send_unix_pid_signal(pid, 15);
            }
            let deadline = Instant::now() + grace;
            while Instant::now() < deadline {
                if pids.iter().all(|&pid| !is_unix_pid_alive(pid)) {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        for &pid in &pids {
            if is_unix_pid_alive(pid) {
                let _ = send_unix_pid_signal(pid, 9);
            }
        }
        let kill_deadline = Instant::now() + Duration::from_millis(250);
        while Instant::now() < kill_deadline {
            if pids.iter().all(|&pid| !is_unix_pid_alive(pid)) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        pids.iter().all(|&pid| !is_unix_pid_alive(pid))
    }
    #[cfg(not(unix))]
    {
        let _ = (cluster_dir, grace);
        false
    }
}

fn postmaster_data_dir_matches(cluster_dir: &Path, recorded_dir: &str) -> bool {
    let trimmed = recorded_dir.trim();
    if trimmed.is_empty() {
        return false;
    }
    let recorded_path = Path::new(trimmed);
    if recorded_path == cluster_dir {
        return true;
    }
    match (fs::canonicalize(cluster_dir), fs::canonicalize(recorded_path)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn read_postmaster_pid(cluster_dir: &Path) -> Option<u32> {
    let raw = fs::read_to_string(cluster_dir.join("postmaster.pid")).ok()?;
    let mut lines = raw.lines();
    let first_line = lines.next()?.trim();
    let pid = first_line.parse::<u32>().ok()?;
    if pid <= 1 || pid > i32::MAX as u32 {
        return None;
    }
    let second_line = lines.next()?;
    if !postmaster_data_dir_matches(cluster_dir, second_line) {
        return None;
    }
    Some(pid)
}

pub(crate) fn force_kill_postmaster_from_pidfile(cluster_dir: &Path, grace: Duration) -> bool {
    let Some(pid) = read_postmaster_pid(cluster_dir) else {
        return false;
    };
    #[cfg(unix)]
    {
        if !is_unix_pid_alive(pid) {
            return true;
        }
        if !verify_postgres_pid_identity(pid) {
            return false;
        }
        let canon_dir = fs::canonicalize(cluster_dir).ok();
        let Some(argv) = read_process_argv(pid) else {
            return false;
        };
        if !argv_matches_cluster_data_dir(&argv, cluster_dir, canon_dir.as_deref()) {
            return false;
        }
        if !grace.is_zero() {
            let _ = send_unix_pid_signal(pid, 15);
            let deadline = Instant::now() + grace;
            while Instant::now() < deadline {
                if !is_unix_pid_alive(pid) {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        let _ = send_unix_pid_signal(pid, 9);
        let kill_deadline = Instant::now() + Duration::from_millis(250);
        while Instant::now() < kill_deadline {
            if !is_unix_pid_alive(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        !is_unix_pid_alive(pid)
    }
    #[cfg(not(unix))]
    {
        let _ = (pid, grace);
        false
    }
}

fn run_pg_ctl_bounded(
    pg_ctl_path: &Path,
    args: &[String],
    timeout: Duration,
) -> Result<bool, String> {
    let mut child = pg_command(pg_ctl_path)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to run pg_ctl: {e}"))?;

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status.success()),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("pg_ctl command timed out".to_string());
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Failed while waiting for pg_ctl: {e}"));
            }
        }
    }
}

#[cfg(unix)]
fn kill_cancellable_pg_child(child: &mut std::process::Child) {
    let raw_pid = child.id();
    if raw_pid > 1 && raw_pid <= i32::MAX as u32 {
        // SAFETY: `raw_pid > 1` and the child was spawned with `process_group(0)`,
        // so `-raw_pid` terminates both `pg_ctl` and any child process (such as a
        // newly spawned `postgres` that has not yet written `postmaster.pid`).
        unsafe {
            let _ = kill(-(raw_pid as i32), 9);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(not(unix))]
fn kill_cancellable_pg_child(child: &mut std::process::Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn run_pg_command_cancellable_with_stdio(
    mut cmd: Command,
    shutting_down: Option<&AtomicBool>,
    poll_interval: Duration,
    capture_stderr: bool,
) -> Result<std::process::Output, String> {
    use std::io::Read;
    use std::sync::mpsc;

    if shutting_down.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return Err("Desktop application is shutting down".to_string());
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(if capture_stderr {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .spawn()
        .map_err(|e| format!("Failed to spawn PostgreSQL command: {e}"))?;

    let stderr_rx = child.stderr.take().map(|mut err_pipe| {
        let (tx, rx) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = err_pipe.read_to_end(&mut buf);
            let _ = tx.send(buf);
        });
        rx
    });

    loop {
        if shutting_down.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            kill_cancellable_pg_child(&mut child);
            return Err("Desktop application is shutting down".to_string());
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                let stderr_buf = stderr_rx
                    .and_then(|rx| rx.recv_timeout(Duration::from_millis(100)).ok())
                    .unwrap_or_default();
                return Ok(std::process::Output {
                    status,
                    stdout: Vec::new(),
                    stderr: stderr_buf,
                });
            }
            Ok(None) => std::thread::sleep(poll_interval),
            Err(e) => {
                kill_cancellable_pg_child(&mut child);
                return Err(format!("Failed while waiting for PostgreSQL command: {e}"));
            }
        }
    }
}

fn run_pg_command_cancellable(
    cmd: Command,
    shutting_down: Option<&AtomicBool>,
    poll_interval: Duration,
) -> Result<std::process::Output, String> {
    run_pg_command_cancellable_with_stdio(cmd, shutting_down, poll_interval, true)
}

pub fn is_cluster_running_cancellable(
    pg_ctl_path: &Path,
    cluster_dir: &Path,
    shutting_down: Option<&AtomicBool>,
) -> bool {
    if shutting_down.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return false;
    }
    if !cluster_dir.join("PG_VERSION").is_file() {
        return false;
    }
    let mut cmd = pg_command(pg_ctl_path);
    cmd.arg("-D").arg(cluster_dir).arg("status");
    run_pg_command_cancellable(cmd, shutting_down, Duration::from_millis(25))
        .map(|o| o.status.success())
        .unwrap_or(false)
}

pub fn is_cluster_running(pg_ctl_path: &Path, cluster_dir: &Path) -> bool {
    is_cluster_running_cancellable(pg_ctl_path, cluster_dir, None)
}

pub fn stop_pg_cluster_bounded(
    pg_ctl_path: &Path,
    cluster_dir: &Path,
    timeout: Duration,
) -> Result<(), String> {
    if !cluster_dir.exists() {
        return Ok(());
    }
    let deadline = Instant::now() + timeout;
    let status_budget = timeout.min(Duration::from_millis(500));
    let status_args = vec![
        "-D".to_string(),
        cluster_dir.to_string_lossy().into_owned(),
        "status".to_string(),
    ];
    if let Ok(false) = run_pg_ctl_bounded(pg_ctl_path, &status_args, status_budget)
        && read_postmaster_pid(cluster_dir).is_none_or(|_pid| {
            #[cfg(unix)]
            {
                !is_unix_pid_alive(_pid)
            }
            #[cfg(not(unix))]
            {
                true
            }
        })
    {
        return Ok(());
    }

    let rem_fast = deadline.saturating_duration_since(Instant::now());
    if !rem_fast.is_zero() {
        let fast_budget = (rem_fast * 2 / 3).max(Duration::from_millis(200)).min(rem_fast);
        let fast_secs = fast_budget.as_secs().max(1).to_string();
        let fast_args = vec![
            "-D".to_string(),
            cluster_dir.to_string_lossy().into_owned(),
            "-m".to_string(),
            "fast".to_string(),
            "-w".to_string(),
            "-t".to_string(),
            fast_secs,
            "stop".to_string(),
        ];
        if let Ok(true) = run_pg_ctl_bounded(pg_ctl_path, &fast_args, fast_budget) {
            return Ok(());
        }
    }

    let rem_imm = deadline.saturating_duration_since(Instant::now());
    if !rem_imm.is_zero() {
        let imm_budget = (rem_imm / 2).max(Duration::from_millis(150)).min(rem_imm);
        let imm_secs = imm_budget.as_secs().max(1).to_string();
        let imm_args = vec![
            "-D".to_string(),
            cluster_dir.to_string_lossy().into_owned(),
            "-m".to_string(),
            "immediate".to_string(),
            "-w".to_string(),
            "-t".to_string(),
            imm_secs,
            "stop".to_string(),
        ];
        if let Ok(true) = run_pg_ctl_bounded(pg_ctl_path, &imm_args, imm_budget) {
            return Ok(());
        }
    }

    let rem_kill = deadline
        .saturating_duration_since(Instant::now())
        .min(Duration::from_millis(200));
    if force_kill_postmaster_from_pidfile(cluster_dir, rem_kill)
        || force_kill_detached_postgres_for_cluster(cluster_dir, rem_kill)
    {
        return Ok(());
    }

    Err("Failed to stop PostgreSQL cluster cleanly before timeout".to_string())
}

pub fn stop_pg_cluster(pg_ctl_path: &Path, cluster_dir: &Path) -> Result<(), String> {
    if !cluster_dir.exists() {
        return Ok(());
    }
    if !is_cluster_running(pg_ctl_path, cluster_dir) {
        return Ok(());
    }
    let fast = pg_command(pg_ctl_path)
        .arg("-D")
        .arg(cluster_dir)
        .arg("-m")
        .arg("fast")
        .arg("-w")
        .arg("-t")
        .arg("15")
        .arg("stop")
        .output()
        .map_err(|e| format!("Failed to run pg_ctl stop: {e}"))?;
    if fast.status.success() {
        return Ok(());
    }

    let immediate = pg_command(pg_ctl_path)
        .arg("-D")
        .arg(cluster_dir)
        .arg("-m")
        .arg("immediate")
        .arg("-w")
        .arg("-t")
        .arg("10")
        .arg("stop")
        .output()
        .map_err(|e| format!("Failed to run pg_ctl immediate stop: {e}"))?;
    if immediate.status.success() {
        return Ok(());
    }
    if force_kill_postmaster_from_pidfile(cluster_dir, Duration::from_millis(250)) {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&immediate.stderr);
    Err(format!("Failed to stop PostgreSQL cluster: {}", stderr.trim()))
}

pub(crate) fn start_pg_cluster_cancellable(
    bins: &PgBinarySet,
    cluster_dir: &Path,
    log_path: &Path,
    port: u16,
    password: &SecretString,
    shutting_down: Option<&AtomicBool>,
) -> Result<(), String> {
    let is_shutting_down = || shutting_down.is_some_and(|flag| flag.load(Ordering::SeqCst));

    if is_shutting_down() {
        return Err("Desktop application is shutting down".to_string());
    }
    if is_cluster_running_cancellable(&bins.pg_ctl, cluster_dir, shutting_down) {
        if is_shutting_down() {
            return Err("Desktop application is shutting down".to_string());
        }
        if shutting_down.is_some() {
            stop_pg_cluster_bounded(&bins.pg_ctl, cluster_dir, Duration::from_secs(3))?;
        } else {
            stop_pg_cluster(&bins.pg_ctl, cluster_dir)?;
        }
    }

    if is_shutting_down() {
        return Err("Desktop application is shutting down".to_string());
    }

    let pg_opts = format!("-p {port} -h 127.0.0.1");
    let mut start_cmd = pg_command(&bins.pg_ctl);
    start_cmd
        .arg("-D")
        .arg(cluster_dir)
        .arg("-l")
        .arg(log_path)
        .arg("-o")
        .arg(&pg_opts)
        .arg("-w")
        .arg("-t")
        .arg("30")
        .arg("start")
        .env("PGPASSWORD", password.expose());

    // On Windows, `postgres.exe` spawned by `pg_ctl start` can inherit open stderr
    // pipes and hold them open indefinitely; use `Stdio::null()` and inspect `log_path`
    // for diagnostics on failure instead.
    let out = match run_pg_command_cancellable_with_stdio(
        start_cmd,
        shutting_down,
        Duration::from_millis(25),
        !cfg!(windows),
    )
    {
        Ok(out) => out,
        Err(err) => {
            if shutting_down.is_some() {
                // `pg_ctl` has been killed and reaped. Catch both any `postmaster.pid`
                // published just before `pg_ctl` died and any `setsid()`-detached `postgres`
                // child that had not written `postmaster.pid` yet.
                let _ = force_kill_postmaster_from_pidfile(cluster_dir, Duration::from_millis(150));
                let _ = force_kill_detached_postgres_for_cluster(
                    cluster_dir,
                    Duration::from_millis(150),
                );
                let _ = stop_pg_cluster_bounded(&bins.pg_ctl, cluster_dir, Duration::from_secs(2));
            }
            return Err(err);
        }
    };

    if !out.status.success() {
        if shutting_down.is_some() {
            let _ = stop_pg_cluster_bounded(&bins.pg_ctl, cluster_dir, Duration::from_secs(3));
        }
        let stderr = String::from_utf8_lossy(&out.stderr);
        let detail = if stderr.trim().is_empty() {
            fs::read_to_string(log_path)
                .ok()
                .map(|s| s.trim().chars().rev().take(500).collect::<String>().chars().rev().collect::<String>())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("exit status {}", out.status))
        } else {
            stderr.trim().to_string()
        };
        return Err(format!("pg_ctl start failed: {detail}"));
    }

    if is_shutting_down() {
        let _ = stop_pg_cluster_bounded(&bins.pg_ctl, cluster_dir, Duration::from_secs(3));
        return Err("Desktop application is shutting down".to_string());
    }

    let port_str = port.to_string();
    let mut ready_cmd = pg_command(&bins.pg_isready);
    ready_cmd
        .args(["-h", "127.0.0.1", "-p", &port_str, "-U", PG_DEFAULT_ROLE])
        .env("PGPASSWORD", password.expose());
    let ready = run_pg_command_cancellable(ready_cmd, shutting_down, Duration::from_millis(25))
        .inspect_err(|_| {
            let _ = stop_pg_cluster_bounded(&bins.pg_ctl, cluster_dir, Duration::from_secs(3));
        })?;

    if !ready.status.success() {
        let _ = stop_pg_cluster_bounded(&bins.pg_ctl, cluster_dir, Duration::from_secs(3));
        let stderr = String::from_utf8_lossy(&ready.stderr);
        return Err(format!("pg_isready check failed: {}", stderr.trim()));
    }

    Ok(())
}

pub fn start_pg_cluster(
    bins: &PgBinarySet,
    cluster_dir: &Path,
    log_path: &Path,
    port: u16,
    password: &SecretString,
) -> Result<(), String> {
    start_pg_cluster_cancellable(bins, cluster_dir, log_path, port, password, None)
}

pub fn ensure_database_exists(
    bins: &PgBinarySet,
    port: u16,
    password: &SecretString,
    db_name: &str,
) -> Result<(), String> {
    let port_str = port.to_string();
    let check_sql = format!(
        "SELECT 1 FROM pg_database WHERE datname = '{}'",
        db_name.replace('\'', "''")
    );
    let check = pg_command(&bins.psql)
        .args([
            "-h",
            "127.0.0.1",
            "-p",
            &port_str,
            "-U",
            PG_DEFAULT_ROLE,
            "-d",
            "postgres",
            "-tAc",
            &check_sql,
        ])
        .env("PGPASSWORD", password.expose())
        .output()
        .map_err(|e| format!("Failed to run psql database check: {e}"))?;

    if !check.status.success() {
        let stderr = String::from_utf8_lossy(&check.stderr);
        return Err(format!("psql database check failed: {}", stderr.trim()));
    }

    let stdout = String::from_utf8_lossy(&check.stdout);
    if stdout.trim() == "1" {
        return Ok(());
    }

    let safe_ident = db_name.replace('"', "\"\"");
    let create_sql = format!("CREATE DATABASE \"{safe_ident}\"");
    let create = pg_command(&bins.psql)
        .args([
            "-h",
            "127.0.0.1",
            "-p",
            &port_str,
            "-U",
            PG_DEFAULT_ROLE,
            "-d",
            "postgres",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            &create_sql,
        ])
        .env("PGPASSWORD", password.expose())
        .output()
        .map_err(|e| format!("Failed to run psql CREATE DATABASE: {e}"))?;

    if !create.status.success() {
        let stderr = String::from_utf8_lossy(&create.stderr);
        return Err(format!("Failed to create database '{db_name}': {}", stderr.trim()));
    }
    Ok(())
}

fn percent_encode_userinfo(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub fn build_postgres_url(port: u16, password: &SecretString, db_name: &str) -> SecretString {
    let mut encoded_pw = percent_encode_userinfo(password.expose());
    let url = format!("postgres://{PG_DEFAULT_ROLE}:{encoded_pw}@127.0.0.1:{port}/{db_name}");
    wipe_string(&mut encoded_pw);
    SecretString::new(url)
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct StartedPg17 {
    pub port: u16,
    pub bin_dir: PathBuf,
    pub cluster_dir: PathBuf,
    pub database_url: SecretString,
}

#[derive(Debug, Clone)]
pub struct PgRuntimeSnapshot {
    #[allow(dead_code)]
    pub initialized: bool,
    pub running: bool,
    pub port: Option<u16>,
    pub bin_dir: Option<PathBuf>,
    pub data_dir: PathBuf,
}

struct ActivePgState {
    port: u16,
    pg_ctl_path: PathBuf,
    bin_dir: PathBuf,
    cluster_dir: PathBuf,
    database_url: SecretString,
}

struct StartingPgState {
    pg_ctl_path: PathBuf,
    cluster_dir: PathBuf,
}

struct StartingClusterGuard {
    slot: Arc<Mutex<Option<StartingPgState>>>,
    committed: bool,
}

impl StartingClusterGuard {
    fn mark_committed(&mut self) {
        self.committed = true;
    }

    fn finish_rollback(mut self, rollback_ok: bool) {
        self.committed = true;
        if rollback_ok && let Ok(mut guard) = self.slot.lock() {
            *guard = None;
        }
    }
}

impl Drop for StartingClusterGuard {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        let target = self
            .slot
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|s| (s.pg_ctl_path.clone(), s.cluster_dir.clone())));
        let stop_ok = match target {
            Some((pg_ctl, cluster_dir)) => {
                stop_pg_cluster_bounded(&pg_ctl, &cluster_dir, Duration::from_secs(3)).is_ok()
            }
            None => true,
        };
        if stop_ok && let Ok(mut guard) = self.slot.lock() {
            *guard = None;
        }
    }
}

pub struct PgSupervisor {
    data_dir: PathBuf,
    resource_dir: Option<PathBuf>,
    lifecycle_lock: Arc<Mutex<()>>,
    active: Arc<Mutex<Option<ActivePgState>>>,
    starting_cluster_dir: Arc<Mutex<Option<StartingPgState>>>,
    shutting_down: Arc<AtomicBool>,
}

impl PgSupervisor {
    pub fn new(data_dir: PathBuf, resource_dir: Option<PathBuf>) -> Self {
        Self {
            data_dir,
            resource_dir,
            lifecycle_lock: Arc::new(Mutex::new(())),
            active: Arc::new(Mutex::new(None)),
            starting_cluster_dir: Arc::new(Mutex::new(None)),
            shutting_down: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn begin_shutdown(&self) {
        let _guard = self.starting_cluster_dir.lock();
        self.shutting_down.store(true, Ordering::SeqCst);
    }

    fn publish_starting_cluster_if_not_shutting_down(
        &self,
        pg_ctl_path: PathBuf,
        cluster_dir: PathBuf,
    ) -> Result<StartingClusterGuard, String> {
        let mut guard = self
            .starting_cluster_dir
            .lock()
            .map_err(|_| "PgSupervisor starting cluster lock poisoned".to_string())?;
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("Desktop application is shutting down".to_string());
        }
        *guard = Some(StartingPgState {
            pg_ctl_path,
            cluster_dir,
        });
        Ok(StartingClusterGuard {
            slot: Arc::clone(&self.starting_cluster_dir),
            committed: false,
        })
    }

    pub fn is_running(&self) -> bool {
        let active_running = self
            .active
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false);
        if active_running {
            return true;
        }
        self.starting_cluster_dir
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn is_initialized(&self) -> bool {
        matches!(inspect_pg_cluster_state(&self.data_dir), Ok(state) if state.is_initialized())
    }

    pub fn inspect_cluster_state(&self) -> Result<PgClusterState, String> {
        inspect_pg_cluster_state(&self.data_dir)
    }

    pub fn snapshot(&self) -> PgRuntimeSnapshot {
        let (active_running, port, bin_dir) = {
            let guard = self.active.lock().ok();
            match guard.as_deref() {
                Some(Some(st)) => (true, Some(st.port), Some(st.bin_dir.clone())),
                _ => (false, None, None),
            }
        };
        let running = active_running
            || self
                .starting_cluster_dir
                .lock()
                .map(|guard| guard.is_some())
                .unwrap_or(false);
        PgRuntimeSnapshot {
            initialized: self.is_initialized(),
            running,
            port,
            bin_dir,
            data_dir: self.data_dir.clone(),
        }
    }

    pub fn current_database_url(&self) -> Option<SecretString> {
        self.active
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|st| st.database_url.clone()))
    }

    pub fn start_pg17(&self, token_store: &dyn TokenStore) -> Result<StartedPg17, String> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("Desktop application is shutting down".to_string());
        }
        let _lifecycle_guard = self
            .lifecycle_lock
            .lock()
            .map_err(|_| "PgSupervisor lifecycle lock poisoned".to_string())?;
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("Desktop application is shutting down".to_string());
        }

        // Fast path if already running in this supervisor instance (drop lock before pg_ctl status).
        let existing_active = self.active.lock().ok().and_then(|guard| {
            guard.as_ref().map(|st| {
                (
                    st.pg_ctl_path.clone(),
                    st.cluster_dir.clone(),
                    StartedPg17 {
                        port: st.port,
                        bin_dir: st.bin_dir.clone(),
                        cluster_dir: st.cluster_dir.clone(),
                        database_url: st.database_url.clone(),
                    },
                )
            })
        });
        if let Some((pg_ctl_path, cluster_dir, started)) = existing_active
            && is_cluster_running_cancellable(&pg_ctl_path, &cluster_dir, Some(&self.shutting_down))
        {
            return Ok(started);
        }

        let secrets = resolve_or_initialize_local_secrets(&self.data_dir, token_store)?;

        // Run automated major-version upgrade hook before starting PG 17.
        pg_upgrade::run_auto_upgrade_if_needed(
            &self.data_dir,
            PG_TARGET_MAJOR,
            self.resource_dir.as_deref(),
            &secrets.pg_password,
        )?;

        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("Desktop application is shutting down".to_string());
        }

        let bins = resolve_pg_binaries(PG_TARGET_MAJOR, self.resource_dir.as_deref())
            .map_err(|e| e.to_string())?;
        let cluster_dir = pg_cluster_dir(&self.data_dir, PG_TARGET_MAJOR);
        let run_dir = pg_run_dir(&self.data_dir, PG_TARGET_MAJOR);

        ensure_cluster_initialized(&bins, &cluster_dir, &run_dir, &secrets.pg_password)?;

        let port = pick_free_localhost_port()?;
        let log_path = run_dir.join("postgresql.log");

        // Atomically verify not shutting down and publish the cluster being started BEFORE
        // spawning PostgreSQL so concurrent shutdown sees `is_running() == true` with no gap.
        let mut starting_guard =
            self.publish_starting_cluster_if_not_shutting_down(bins.pg_ctl.clone(), cluster_dir.clone())?;

        if let Err(err) = start_pg_cluster_cancellable(
            &bins,
            &cluster_dir,
            &log_path,
            port,
            &secrets.pg_password,
            Some(&self.shutting_down),
        ) {
            let rollback_ok =
                stop_pg_cluster_bounded(&bins.pg_ctl, &cluster_dir, Duration::from_secs(3)).is_ok();
            starting_guard.finish_rollback(rollback_ok);
            return Err(err);
        }

        if self.shutting_down.load(Ordering::SeqCst) {
            let rollback_ok =
                stop_pg_cluster_bounded(&bins.pg_ctl, &cluster_dir, Duration::from_secs(3)).is_ok();
            starting_guard.finish_rollback(rollback_ok);
            return Err("Desktop application is shutting down".to_string());
        }

        let finish_start = || -> Result<StartedPg17, String> {
            ensure_database_exists(&bins, port, &secrets.pg_password, PG_DEFAULT_DB)?;

            if self.shutting_down.load(Ordering::SeqCst) {
                return Err("Desktop application is shutting down".to_string());
            }

            let now_secs = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs().to_string())
                .unwrap_or_else(|_| "0".to_string());
            let marker = ClusterMarker {
                pg_major: PG_TARGET_MAJOR,
                port,
                db_name: PG_DEFAULT_DB.to_string(),
                role: PG_DEFAULT_ROLE.to_string(),
                organization_id: "local".to_string(),
                initialized_at: now_secs,
            };
            let marker_path = cluster_marker_path(&self.data_dir, PG_TARGET_MAJOR);
            let marker_json = serde_json::to_string_pretty(&marker)
                .map_err(|e| format!("Failed to serialize .oe-cluster.json: {e}"))?;
            fs::write(&marker_path, marker_json)
                .map_err(|e| format!("Failed to write .oe-cluster.json: {e}"))?;
            set_file_0600(&marker_path);

            let database_url = build_postgres_url(port, &secrets.pg_password, PG_DEFAULT_DB);

            let mut guard = self
                .active
                .lock()
                .map_err(|_| "PgSupervisor lock poisoned".to_string())?;
            if self.shutting_down.load(Ordering::SeqCst) {
                return Err("Desktop application is shutting down".to_string());
            }
            *guard = Some(ActivePgState {
                port,
                pg_ctl_path: bins.pg_ctl.clone(),
                bin_dir: bins.bin_dir.clone(),
                cluster_dir: cluster_dir.clone(),
                database_url: database_url.clone(),
            });
            drop(guard);
            if let Ok(mut starting) = self.starting_cluster_dir.lock() {
                *starting = None;
            }

            Ok(StartedPg17 {
                port,
                bin_dir: bins.bin_dir.clone(),
                cluster_dir: cluster_dir.clone(),
                database_url,
            })
        };

        let result = finish_start();
        if result.is_ok() {
            starting_guard.mark_committed();
        } else {
            let rollback_ok =
                stop_pg_cluster_bounded(&bins.pg_ctl, &cluster_dir, Duration::from_secs(3)).is_ok();
            starting_guard.finish_rollback(rollback_ok);
        }
        result
    }

    #[allow(dead_code)]
    pub fn stop_pg17(&self) -> Result<(), String> {
        stop_pg17_locked_parts(
            &self.lifecycle_lock,
            &self.active,
            &self.starting_cluster_dir,
            None,
        )
    }

    pub async fn stop_pg17_bounded(&self, timeout: Duration) -> Result<(), String> {
        let cluster_dir = {
            let active_dir = self
                .active
                .lock()
                .map_err(|_| "PgSupervisor lock poisoned".to_string())?
                .as_ref()
                .map(|st| st.cluster_dir.clone());
            if let Some(dir) = active_dir {
                dir
            } else {
                let starting_dir = self
                    .starting_cluster_dir
                    .lock()
                    .map_err(|_| "PgSupervisor starting cluster lock poisoned".to_string())?
                    .as_ref()
                    .map(|st| st.cluster_dir.clone());
                let Some(dir) = starting_dir else {
                    return Ok(());
                };
                dir
            }
        };

        let lifecycle_lock = Arc::clone(&self.lifecycle_lock);
        let active = Arc::clone(&self.active);
        let starting_cluster_dir = Arc::clone(&self.starting_cluster_dir);
        let handle = tokio::task::spawn_blocking(move || {
            stop_pg17_locked_parts(&lifecycle_lock, &active, &starting_cluster_dir, Some(timeout))
        });

        match tokio::time::timeout(timeout, handle).await {
            Ok(Ok(res)) => res,
            Ok(Err(join_err)) => Err(format!("PostgreSQL stop task panicked: {join_err}")),
            Err(_) => {
                let kill_cluster_dir = cluster_dir.clone();
                let killed = tokio::time::timeout(
                    Duration::from_millis(450),
                    tokio::task::spawn_blocking(move || {
                        force_kill_postmaster_from_pidfile(&kill_cluster_dir, Duration::ZERO)
                            || force_kill_detached_postgres_for_cluster(
                                &kill_cluster_dir,
                                Duration::ZERO,
                            )
                    }),
                )
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or(false);
                if killed {
                    if let Ok(mut guard) = self.active.try_lock()
                        && let Some(st) = guard.take()
                    {
                        drop(st.database_url);
                    }
                    if let Ok(mut guard) = self.starting_cluster_dir.try_lock() {
                        *guard = None;
                    }
                }
                Err("Timed out stopping PostgreSQL cluster".to_string())
            }
        }
    }

    fn stop_pg17_locked(&self) -> Result<(), String> {
        let (pg_ctl_path, cluster_dir, is_active) = {
            let active_pair = self
                .active
                .lock()
                .map_err(|_| "PgSupervisor lock poisoned".to_string())?
                .as_ref()
                .map(|st| (st.pg_ctl_path.clone(), st.cluster_dir.clone()));
            if let Some((pg_ctl, dir)) = active_pair {
                (pg_ctl, dir, true)
            } else {
                let starting_pair = self
                    .starting_cluster_dir
                    .lock()
                    .map_err(|_| "PgSupervisor starting cluster lock poisoned".to_string())?
                    .as_ref()
                    .map(|st| (st.pg_ctl_path.clone(), st.cluster_dir.clone()));
                let Some((pg_ctl, dir)) = starting_pair else {
                    return Ok(());
                };
                (pg_ctl, dir, false)
            }
        };

        let res = stop_pg_cluster(&pg_ctl_path, &cluster_dir);
        if res.is_ok() {
            if is_active {
                if let Ok(mut guard) = self.active.lock()
                    && let Some(st) = guard.take()
                {
                    drop(st.database_url);
                }
            } else if let Ok(mut guard) = self.starting_cluster_dir.lock() {
                *guard = None;
            }
        }
        res
    }
}

fn stop_pg17_locked_parts(
    lifecycle_lock: &Mutex<()>,
    active: &Mutex<Option<ActivePgState>>,
    starting_cluster_dir: &Mutex<Option<StartingPgState>>,
    timeout: Option<Duration>,
) -> Result<(), String> {
    let _lifecycle_guard = lifecycle_lock
        .lock()
        .map_err(|_| "PgSupervisor lifecycle lock poisoned".to_string())?;

    let (pg_ctl_path, cluster_dir, is_active) = {
        let active_pair = active
            .lock()
            .map_err(|_| "PgSupervisor lock poisoned".to_string())?
            .as_ref()
            .map(|st| (st.pg_ctl_path.clone(), st.cluster_dir.clone()));
        if let Some((pg_ctl, dir)) = active_pair {
            (pg_ctl, dir, true)
        } else {
            let starting_pair = starting_cluster_dir
                .lock()
                .map_err(|_| "PgSupervisor starting cluster lock poisoned".to_string())?
                .as_ref()
                .map(|st| (st.pg_ctl_path.clone(), st.cluster_dir.clone()));
            let Some((pg_ctl, dir)) = starting_pair else {
                return Ok(());
            };
            (pg_ctl, dir, false)
        }
    };

    let res = match timeout {
        Some(limit) => stop_pg_cluster_bounded(&pg_ctl_path, &cluster_dir, limit),
        None => stop_pg_cluster(&pg_ctl_path, &cluster_dir),
    };
    if res.is_ok() {
        if is_active {
            if let Ok(mut guard) = active.lock()
                && let Some(st) = guard.take()
            {
                drop(st.database_url);
            }
        } else if let Ok(mut guard) = starting_cluster_dir.lock() {
            *guard = None;
        }
    }
    res
}

impl Drop for PgSupervisor {
    fn drop(&mut self) {
        let _ = self.stop_pg17_locked();
    }
}

#[cfg(test)]
mod tests {
    use super::{
        ClusterMarker, DesktopLifecycleAction, DesktopRunEventKind, EphemeralPwFile,
        LocalModeConfig, build_initdb_args, build_pg_hba_conf, build_postgres_url,
        build_postgresql_auto_conf, cluster_marker_path, ensure_cluster_initialized,
        evaluate_run_event_policy, load_local_config, pg_command, resolve_pg_locale_env,
        save_local_config,
    };
    use crate::binary_resolver::{
        ResolverEnvOverrides, resolve_pg_binaries_with_inputs,
        test_support::create_mock_pg_bin_dir,
    };
    use crate::keychain::SecretString;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "oe-pgsup-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn builds_cross_platform_initdb_args_with_builtin_locale_and_fallback() {
        let cluster = Path::new("/tmp/pg17/cluster");
        let pwfile = Path::new("/tmp/pg17/run/.pwfile");

        let builtin = build_initdb_args(cluster, pwfile, true);
        assert!(builtin.contains(&"--username=owneverything".to_string()));
        assert!(builtin.contains(&"--auth=scram-sha-256".to_string()));
        assert!(builtin.contains(&"--encoding=UTF8".to_string()));
        assert!(builtin.contains(&"--locale-provider=builtin".to_string()));
        assert!(builtin.contains(&"--builtin-locale=C.UTF-8".to_string()));
        assert!(builtin.contains(&"--pwfile=/tmp/pg17/run/.pwfile".to_string()));

        let fallback = build_initdb_args(cluster, pwfile, false);
        assert!(fallback.contains(&"--no-locale".to_string()));
        assert!(!fallback.iter().any(|a| a.contains("locale-provider")));
    }

    #[test]
    fn enforces_localhost_only_auto_conf_and_scram_only_pg_hba() {
        let long_run_dir = Path::new(
            "/Users/someone/Library/Application Support/OwnEverything/very/long/path/exceeding/103/bytes/pg17/run",
        );
        let conf = build_postgresql_auto_conf(long_run_dir);
        assert!(conf.contains("listen_addresses = '127.0.0.1'"));
        assert!(conf.contains("max_connections = 30"));
        assert!(conf.contains("shared_buffers = '64MB'"));
        assert!(conf.contains("wal_level = minimal"));
        assert!(conf.contains("max_wal_senders = 0"));
        assert!(conf.contains("fsync = on"));
        assert!(conf.contains("unix_socket_directories = ''"));

        let hba = build_pg_hba_conf();
        assert!(hba.contains("local   all   all                 scram-sha-256"));
        assert!(hba.contains("host    all   all   127.0.0.1/32  scram-sha-256"));
        assert!(!hba.contains("trust"));
        assert!(!hba.contains("0.0.0.0/0"));
        assert!(!hba.contains("::0/0"));
    }

    #[test]
    fn pg_command_injects_lc_all_and_lang_fallbacks() {
        assert_eq!(
            resolve_pg_locale_env(None, None),
            ("C".to_string(), "C.UTF-8".to_string())
        );
        assert_eq!(
            resolve_pg_locale_env(Some("  "), Some("")),
            ("C".to_string(), "C.UTF-8".to_string())
        );
        assert_eq!(
            resolve_pg_locale_env(Some("en_US.UTF-8"), Some("en_US.UTF-8")),
            ("en_US.UTF-8".to_string(), "en_US.UTF-8".to_string())
        );

        let cmd = pg_command(Path::new("pg_ctl"));
        let envs: std::collections::HashMap<_, _> = cmd
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_string_lossy().into_owned(), v?.to_string_lossy().into_owned())))
            .collect();
        assert!(!envs.get("LC_ALL").map(|v| v.trim().is_empty()).unwrap_or(true));
        assert!(!envs.get("LANG").map(|v| v.trim().is_empty()).unwrap_or(true));
    }

    #[test]
    fn ephemeral_pwfile_cleans_up_on_drop_and_failure() {
        let dir = temp_dir("pwfile");
        let pw = SecretString::new("ephemeral-secret-pw".to_string());
        let captured_path: PathBuf;

        {
            let guard = EphemeralPwFile::create(&dir, &pw).unwrap();
            captured_path = guard.path().to_path_buf();
            assert!(captured_path.is_file());
            assert_eq!(fs::read_to_string(&captured_path).unwrap(), "ephemeral-secret-pw");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(&captured_path).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600);
            }
        }
        assert!(!captured_path.exists());

        // Also verify cleanup during unwind
        let dir_clone = dir.clone();
        let panic_res = std::panic::catch_unwind(move || {
            let pw2 = SecretString::new("panic-pw".to_string());
            let guard = EphemeralPwFile::create(&dir_clone, &pw2).unwrap();
            let p = guard.path().to_path_buf();
            assert!(p.is_file());
            panic!("simulated failure");
        });
        assert!(panic_res.is_err());
        let remaining: Vec<_> = fs::read_dir(&dir).unwrap().collect();
        assert!(remaining.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_cluster_initialized_writes_0700_dirs_and_no_secrets_in_configs() {
        let base = temp_dir("init");
        let bins_root = base.join("bins");
        let bin_dir = create_mock_pg_bin_dir(&bins_root, 17);
        let env = ResolverEnvOverrides {
            pg17_bin_dir: Some(bin_dir.to_string_lossy().into_owned()),
            ..Default::default()
        };
        let bins = resolve_pg_binaries_with_inputs(17, None, &env, &[], false).unwrap();

        let data_dir = base.join("data");
        let cluster_dir = data_dir.join("pg17").join("cluster");
        let run_dir = data_dir.join("pg17").join("run");
        let pw = SecretString::new("super_secret_db_pass".to_string());

        ensure_cluster_initialized(&bins, &cluster_dir, &run_dir, &pw).unwrap();
        assert!(cluster_dir.join("postgresql.auto.conf").is_file());
        assert!(cluster_dir.join("pg_hba.conf").is_file());
        let hba = fs::read_to_string(cluster_dir.join("pg_hba.conf")).unwrap();
        assert!(!hba.contains("trust"));
        assert!(!hba.contains("super_secret_db_pass"));

        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&cluster_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&run_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );

        let local_cfg = LocalModeConfig {
            mode: "local".to_string(),
            preferred_web_port: Some(4321),
        };
        save_local_config(&data_dir, &local_cfg).unwrap();
        let loaded = load_local_config(&data_dir);
        assert_eq!(loaded, local_cfg);

        let marker = ClusterMarker {
            pg_major: 17,
            port: 55123,
            db_name: "owneverything".to_string(),
            role: "owneverything".to_string(),
            organization_id: "local".to_string(),
            initialized_at: "12345".to_string(),
        };
        let marker_json = serde_json::to_string_pretty(&marker).unwrap();
        fs::write(cluster_marker_path(&data_dir, 17), &marker_json).unwrap();
        assert!(!marker_json.contains("password"));
        assert!(!marker_json.contains("authSecret"));
        assert!(!marker_json.contains("agentEncryptionKey"));

        let url = build_postgres_url(55123, &pw, "owneverything");
        assert_eq!(
            url.expose(),
            "postgres://owneverything:super_secret_db_pass@127.0.0.1:55123/owneverything"
        );
        assert_eq!(format!("{url:?}"), "[REDACTED]");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn run_event_lifecycle_keeps_local_pg_alive_on_window_close_and_stops_on_exit() {
        assert_eq!(
            evaluate_run_event_policy(DesktopRunEventKind::WindowClose, true, false, true),
            DesktopLifecycleAction::HideMainWindowAndKeepLocalAlive
        );
        // When tray is unavailable, WindowClose must allow exit so local PG shuts down cleanly
        assert_eq!(
            evaluate_run_event_policy(DesktopRunEventKind::WindowClose, true, false, false),
            DesktopLifecycleAction::AllowDefaultExit
        );
        assert_eq!(
            evaluate_run_event_policy(DesktopRunEventKind::WindowClose, true, true, true),
            DesktopLifecycleAction::AllowDefaultExit
        );
        assert_eq!(
            evaluate_run_event_policy(DesktopRunEventKind::WindowClose, false, false, true),
            DesktopLifecycleAction::AllowDefaultExit
        );
        // Cmd+Q / Dock Quit (ExitRequested) must ALWAYS allow exit even when tray is active
        assert_eq!(
            evaluate_run_event_policy(DesktopRunEventKind::ExitRequested, true, false, true),
            DesktopLifecycleAction::AllowDefaultExit
        );
        assert_eq!(
            evaluate_run_event_policy(DesktopRunEventKind::Exit, true, false, true),
            DesktopLifecycleAction::ShutdownLocalAndSidecar
        );
        assert_eq!(
            evaluate_run_event_policy(DesktopRunEventKind::Exit, false, false, false),
            DesktopLifecycleAction::ShutdownLocalAndSidecar
        );
    }

    #[test]
    fn fails_closed_when_pg_version_exists_and_local_keychain_secrets_are_missing() {
        use super::resolve_or_initialize_local_secrets;
        use crate::keychain::{
            LOCAL_AGENT_ENCRYPTION_KEY, LOCAL_AUTH_SECRET_KEY, LOCAL_PG17_PASSWORD_KEY,
            TokenStore, test_support::InMemoryTokenStore,
        };

        let base = temp_dir("fail-closed-secrets");
        let data_dir = base.join("data");
        let cluster_dir = data_dir.join("pg17").join("cluster");
        fs::create_dir_all(&cluster_dir).unwrap();
        fs::write(cluster_dir.join("PG_VERSION"), "17\n").unwrap();

        let store = InMemoryTokenStore::default();
        // Empty Keychain with existing PG_VERSION must fail closed (not mint new keys)
        let err = resolve_or_initialize_local_secrets(&data_dir, &store).unwrap_err();
        assert!(err.contains("refusing to regenerate keys"));
        assert!(!store.has_token(LOCAL_PG17_PASSWORD_KEY));
        assert!(!store.has_token(LOCAL_AUTH_SECRET_KEY));
        assert!(!store.has_token(LOCAL_AGENT_ENCRYPTION_KEY));

        // Partial Keychain (only password present) must also fail closed
        store
            .set_token(LOCAL_PG17_PASSWORD_KEY, "existing-pw-abc")
            .unwrap();
        let err2 = resolve_or_initialize_local_secrets(&data_dir, &store).unwrap_err();
        assert!(err2.contains("missing or incomplete"));
        assert!(!store.has_token(LOCAL_AGENT_ENCRYPTION_KEY));

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn pg_supervisor_start_and_stop_lifecycle_writes_marker_without_secrets() {
        use super::{PgSupervisor, cluster_marker_path};
        use crate::binary_resolver::{REQUIRED_PG_BINARIES, exe_name};
        use crate::keychain::test_support::InMemoryTokenStore;

        let base = temp_dir("sup-lifecycle");
        let res_dir = base.join("resources");
        let bin_dir = res_dir.join("postgres").join("17").join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let state_file = base.join("pg-running.flag");
        let calls_log = base.join("pg-calls.log");

        for name in REQUIRED_PG_BINARIES {
            let path = bin_dir.join(exe_name(name));
            let script = match *name {
                "pg_ctl" => format!(
                    "#!/bin/sh\n\
                     if [ \"$1\" = \"--version\" ]; then echo \"pg_ctl (PostgreSQL) 17.4\"; exit 0; fi\n\
                     echo \"pg_ctl:$*\" >> \"{}\"\n\
                     case \"$*\" in\n\
                       *\" status\"*) [ -f \"{}\" ] && exit 0 || exit 3 ;;\n\
                       *\" start\"*) touch \"{}\" ;;\n\
                       *\" stop\"*) rm -f \"{}\" ;;\n\
                     esac\n\
                     exit 0\n",
                    calls_log.display(),
                    state_file.display(),
                    state_file.display(),
                    state_file.display(),
                ),
                "initdb" => format!(
                    "#!/bin/sh\n\
                     mkdir -p \"$2\"\n\
                     echo \"17\" > \"$2/PG_VERSION\"\n\
                     exit 0\n"
                ),
                "psql" => "#!/bin/sh\necho \"1\"\nexit 0\n".to_string(),
                _ => "#!/bin/sh\nexit 0\n".to_string(),
            };
            fs::write(&path, script).unwrap();
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let data_dir = base.join("data");
        let store = InMemoryTokenStore::default();
        let sup = PgSupervisor::new(data_dir.clone(), Some(res_dir));

        let started = sup.start_pg17(&store).unwrap();
        assert!(started.port > 0);
        assert!(sup.is_initialized());
        let snap = sup.snapshot();
        assert!(snap.running);
        assert_eq!(snap.port, Some(started.port));
        assert!(state_file.is_file());

        let marker_raw = fs::read_to_string(cluster_marker_path(&data_dir, 17)).unwrap();
        assert!(marker_raw.contains("\"pgMajor\": 17"));
        assert!(!marker_raw.contains("password"));
        assert!(!marker_raw.contains("authSecret"));

        sup.stop_pg17().unwrap();
        assert!(!state_file.exists());
        assert!(!sup.snapshot().running);

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn real_pg17_starts_cleanly_with_long_data_dir_exceeding_103_bytes() {
        use super::PgSupervisor;
        use crate::binary_resolver::resolve_pg_binaries;
        use crate::keychain::test_support::InMemoryTokenStore;

        if resolve_pg_binaries(17, None).is_err() {
            // Skip gracefully on CI environments without PostgreSQL 17 installed.
            return;
        }

        let base = temp_dir("real-pg17-long-path");
        let long_data_dir = base
            .join("very-long-nested-application-support-directory-segment-one")
            .join("very-long-nested-application-support-directory-segment-two")
            .join("data");
        assert!(long_data_dir.to_string_lossy().len() > 110);

        let store = InMemoryTokenStore::default();
        let sup = PgSupervisor::new(long_data_dir, None);
        let started = sup.start_pg17(&store).expect("real PG 17 starts with >103-byte path");
        assert!(started.port > 0);
        assert!(sup.snapshot().running);

        sup.stop_pg17().expect("real PG 17 stops cleanly");
        assert!(!sup.snapshot().running);

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_pg17_retains_active_state_on_failure_and_kills_hanging_pg_ctl_via_pidfile() {
        use super::{ActivePgState, PgSupervisor, is_unix_pid_alive};
        use crate::keychain::SecretString;
        use std::os::unix::fs::PermissionsExt;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        let base = temp_dir("sup-stop-fail-and-pidkill");
        let cluster_dir = base.join("pg17").join("cluster");
        fs::create_dir_all(&cluster_dir).unwrap();
        fs::write(cluster_dir.join("PG_VERSION"), "17\n").unwrap();

        let failing_pg_ctl = base.join("failing-pg_ctl");
        fs::write(
            &failing_pg_ctl,
            "#!/bin/sh\n\
             case \"$*\" in\n\
               *\" status\"*) exit 0 ;;\n\
               *\" stop\"*) exit 1 ;;\n\
             esac\n\
             exit 0\n",
        )
        .unwrap();
        fs::set_permissions(&failing_pg_ctl, fs::Permissions::from_mode(0o755)).unwrap();

        let sup = PgSupervisor::new(base.clone(), None);
        *sup.active.lock().unwrap() = Some(ActivePgState {
            port: 55432,
            pg_ctl_path: failing_pg_ctl,
            bin_dir: base.clone(),
            cluster_dir: cluster_dir.clone(),
            database_url: SecretString::new("postgres://localhost/test".to_string()),
        });

        // When stop fails and cluster still reports running, tracked active state MUST be retained.
        assert!(sup.stop_pg17().is_err());
        assert!(sup.snapshot().running);

        // Now simulate a hanging pg_ctl with a real detached postgres process recorded in postmaster.pid.
        let fake_postgres = compile_mock_postgres_binary(&base);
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
        assert!(is_unix_pid_alive(postmaster_pid));
        fs::write(
            cluster_dir.join("postmaster.pid"),
            format!("{postmaster_pid}\n{}\n", cluster_dir.display()),
        )
        .unwrap();

        let hanging_pg_ctl = base.join("hanging-pg_ctl");
        fs::write(
            &hanging_pg_ctl,
            "#!/bin/sh\n\
             case \"$*\" in\n\
               *\" status\"*) exit 0 ;;\n\
               *\" stop\"*) sleep 30 ;;\n\
             esac\n\
             exit 0\n",
        )
        .unwrap();
        fs::set_permissions(&hanging_pg_ctl, fs::Permissions::from_mode(0o755)).unwrap();
        sup.active.lock().unwrap().as_mut().unwrap().pg_ctl_path = hanging_pg_ctl;

        let started = Instant::now();
        let _ = sup.stop_pg17_bounded(Duration::from_millis(300)).await;
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(2),
            "stop_pg17_bounded must finish within bounded timeout, took {elapsed:?}"
        );
        assert!(
            !is_unix_pid_alive(postmaster_pid),
            "postmaster pid {postmaster_pid} must be terminated via SIGKILL fallback"
        );
        assert!(
            !sup.snapshot().running,
            "tracked state should be cleared once postmaster termination is confirmed"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn force_kill_postmaster_rejects_pid_1_and_stale_mismatched_pidfile() {
        use super::{force_kill_postmaster_from_pidfile, is_unix_pid_alive, send_unix_pid_signal};
        use std::process::{Command, Stdio};
        use std::time::Duration;

        let base = temp_dir("pidfile-safety");
        let cluster_dir = base.join("pg17").join("cluster");
        fs::create_dir_all(&cluster_dir).unwrap();

        // 1. pid = 1 must ALWAYS be rejected (never signal PID 1 / -1).
        fs::write(
            cluster_dir.join("postmaster.pid"),
            format!("1\n{}\n", cluster_dir.display()),
        )
        .unwrap();
        assert!(!force_kill_postmaster_from_pidfile(&cluster_dir, Duration::ZERO));

        // 2. Mismatched line-2 data dir must be rejected even for a live postgres-named process.
        let fake_postgres = base.join("postgres");
        std::os::unix::fs::symlink("/bin/sleep", &fake_postgres).unwrap();
        let pg_out = Command::new("/bin/sh")
            .args([
                "-c",
                "\"$1\" 30 >/dev/null 2>&1 & echo $!",
                "sh",
                fake_postgres.to_str().unwrap(),
            ])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .unwrap();
        let pg_pid: u32 = String::from_utf8_lossy(&pg_out.stdout)
            .trim()
            .parse()
            .unwrap();
        assert!(is_unix_pid_alive(pg_pid));

        fs::write(
            cluster_dir.join("postmaster.pid"),
            format!("{pg_pid}\n/tmp/some-other-cluster\n"),
        )
        .unwrap();
        assert!(!force_kill_postmaster_from_pidfile(&cluster_dir, Duration::ZERO));
        assert!(is_unix_pid_alive(pg_pid));
        let _ = send_unix_pid_signal(pg_pid, 9);

        // 3. Matching data dir with a non-postgres process (stale PID reuse) must be rejected.
        let sleep_out = Command::new("/bin/sh")
            .args(["-c", "sleep 30 >/dev/null 2>&1 & echo $!"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .unwrap();
        let sleep_pid: u32 = String::from_utf8_lossy(&sleep_out.stdout)
            .trim()
            .parse()
            .unwrap();
        assert!(is_unix_pid_alive(sleep_pid));

        fs::write(
            cluster_dir.join("postmaster.pid"),
            format!("{sleep_pid}\n{}\n", cluster_dir.display()),
        )
        .unwrap();
        assert!(!force_kill_postmaster_from_pidfile(&cluster_dir, Duration::ZERO));
        assert!(
            is_unix_pid_alive(sleep_pid),
            "non-postgres process must never be killed on stale postmaster.pid reuse"
        );
        let _ = send_unix_pid_signal(sleep_pid, 9);

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_kills_unpublished_starting_cluster_via_pidfile() {
        use super::{PgSupervisor, is_unix_pid_alive, send_unix_pid_signal};
        use std::os::unix::fs::PermissionsExt;
        use std::process::{Command, Stdio};
        use std::sync::{Arc, Barrier};
        use std::time::Duration;

        // 1. Concurrent barrier test: `begin_shutdown()` and
        // `publish_starting_cluster_if_not_shutting_down()` share a lock so either
        // startup rejects OR `is_running()` is already true the moment `begin_shutdown()` returns.
        for _ in 0..50 {
            let sup = Arc::new(PgSupervisor::new(temp_dir("pg-race-noop"), None));
            let barrier = Arc::new(Barrier::new(2));
            let sup_start = Arc::clone(&sup);
            let b_start = Arc::clone(&barrier);
            let start_handle = std::thread::spawn(move || {
                b_start.wait();
                sup_start
                    .publish_starting_cluster_if_not_shutting_down(
                        PathBuf::from("/nonexistent/pg_ctl"),
                        PathBuf::from("/nonexistent/cluster"),
                    )
                    .map(|mut g| g.mark_committed())
            });
            barrier.wait();
            sup.begin_shutdown();
            let running_immediately = sup.is_running();
            let reg_res = start_handle.join().unwrap();
            if reg_res.is_ok() {
                assert!(
                    running_immediately,
                    "if startup won the race before begin_shutdown, is_running() must be true immediately after begin_shutdown() returns"
                );
            }
            let _ = fs::remove_dir_all(sup.data_dir());
        }

        // 2. End-to-end starting cluster registration + failed compensating rollback retention
        // + stop_pg17_bounded killing the postmaster via pidfile.
        let base = temp_dir("unpublished-starting-pg");
        let cluster_dir = base.join("pg17").join("cluster");
        let bin_dir = base.join("bin");
        fs::create_dir_all(&cluster_dir).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();

        // Mock pg_ctl that hangs on `stop` so stop_pg17_bounded hits the pidfile fallback.
        let pg_ctl_path = bin_dir.join("pg_ctl");
        fs::write(&pg_ctl_path, "#!/bin/sh\nsleep 30\n").unwrap();
        fs::set_permissions(&pg_ctl_path, fs::Permissions::from_mode(0o755)).unwrap();

        // Spawn a mock postgres process named `postgres` with `-D <cluster_dir>` matching line 2.
        let fake_postgres = compile_mock_postgres_binary(&base);
        let pg_out = Command::new("/bin/sh")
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
        let pg_pid: u32 = String::from_utf8_lossy(&pg_out.stdout)
            .trim()
            .parse()
            .unwrap();
        assert!(is_unix_pid_alive(pg_pid));

        fs::write(
            cluster_dir.join("postmaster.pid"),
            format!("{pg_pid}\n{}\n", cluster_dir.display()),
        )
        .unwrap();

        let sup = PgSupervisor::new(base.clone(), None);
        assert!(!sup.is_running());

        // Publish through the real production helper (while lifecycle_lock is held by startup).
        let held_lifecycle = sup.lifecycle_lock.lock().unwrap();
        let guard = sup
            .publish_starting_cluster_if_not_shutting_down(pg_ctl_path, cluster_dir.clone())
            .expect("publish should succeed before begin_shutdown");
        assert!(sup.is_running());
        assert!(sup.snapshot().running);

        // If compensating rollback fails (rollback_ok = false), ownership MUST be retained.
        guard.finish_rollback(false);
        assert!(
            sup.is_running(),
            "starting_cluster_dir must remain populated when rollback fails"
        );

        sup.begin_shutdown();
        assert!(
            sup.publish_starting_cluster_if_not_shutting_down(
                PathBuf::from("/bin/true"),
                cluster_dir.clone(),
            )
            .is_err(),
            "publish after begin_shutdown must fail"
        );

        let rt = tokio::runtime::Runtime::new().unwrap();
        let res = rt.block_on(sup.stop_pg17_bounded(Duration::from_millis(200)));
        assert!(
            res.is_err(),
            "expected bounded timeout while lifecycle_lock/pg_ctl is held, got {res:?}"
        );
        drop(held_lifecycle);

        assert!(
            !is_unix_pid_alive(pg_pid),
            "unpublished starting postmaster pid {pg_pid} must be killed by stop_pg17_bounded"
        );
        assert!(!sup.is_running());

        let _ = send_unix_pid_signal(pg_pid, 9);
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    fn compile_mock_postgres_binary(base: &Path) -> PathBuf {
        let fake_postgres = base.join("postgres");
        let fake_postgres_src = base.join("fake_postgres.c");
        fs::write(
            &fake_postgres_src,
            "#include <unistd.h>\nint main(void) { for (;;) sleep(1); return 0; }\n",
        )
        .unwrap();
        let cc_bin = std::env::var("CC").unwrap_or_else(|_| "cc".to_string());
        let cc_status = std::process::Command::new(&cc_bin)
            .args([
                "-o",
                fake_postgres.to_str().unwrap(),
                fake_postgres_src.to_str().unwrap(),
            ])
            .status()
            .expect("C compiler (`cc`) must execute to build mock postgres binary");
        assert!(
            cc_status.success(),
            "C compiler (`cc`) failed building mock postgres binary: {cc_status}"
        );
        fake_postgres
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_aborts_stalled_pg_ctl_start_before_pidfile_without_launching_postgres() {
        use super::{
            PgBinarySet, PgSupervisor, is_unix_pid_alive, send_unix_pid_signal,
            start_pg_cluster_cancellable,
        };
        use crate::keychain::SecretString;
        use std::os::unix::fs::PermissionsExt;
        use std::process::Command;
        use std::sync::Arc;
        use std::time::{Duration, Instant};

        assert!(
            Command::new("node").arg("--version").output().is_ok(),
            "node must be available to run detached mock postgres test"
        );

        let base = temp_dir("stalled-pgctl-start");
        let cluster_dir = base.join("pg17").join("cluster");
        let bin_dir = base.join("bin");
        fs::create_dir_all(&cluster_dir).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();
        fs::write(cluster_dir.join("PG_VERSION"), "17\n").unwrap();

        let fake_postgres = compile_mock_postgres_binary(&base);

        let early_child_pid_file = base.join("early_postgres_child.pid");
        let launched_flag = base.join("launched_postgres.flag");
        let helper_script = base.join("spawn-setsid-postgres.mjs");
        fs::write(
            &helper_script,
            format!(
                r#"
import fs from "node:fs";
import {{ spawn }} from "node:child_process";

const child = spawn({fake_pg}, ["-D", {cluster}, "30"], {{
  detached: true,
  stdio: ["ignore", "ignore", "inherit"],
}});
fs.writeFileSync({pid_file}, String(child.pid ?? ""));
child.unref();
"#,
                fake_pg = serde_json::to_string(&fake_postgres.to_string_lossy()).unwrap(),
                cluster = serde_json::to_string(&cluster_dir.to_string_lossy()).unwrap(),
                pid_file = serde_json::to_string(&early_child_pid_file.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();

        let pg_ctl_path = bin_dir.join("pg_ctl");
        // Reproduce pg_ctl calling setsid() in its forked `postgres` child (with inherited
        // stderr and `-D <cluster_dir>` args) BEFORE `postmaster.pid` is written!
        fs::write(
            &pg_ctl_path,
            format!(
                r#"#!/bin/sh
case "$*" in
  *status*)
    exit 3
    ;;
  *start*)
    node {helper}
    sleep 5
    touch {launched}
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
"#,
                helper = helper_script.display(),
                launched = launched_flag.display(),
            ),
        )
        .unwrap();
        fs::set_permissions(&pg_ctl_path, fs::Permissions::from_mode(0o755)).unwrap();

        let pg_isready_path = bin_dir.join("pg_isready");
        fs::write(&pg_isready_path, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&pg_isready_path, fs::Permissions::from_mode(0o755)).unwrap();

        let dummy_bin = bin_dir.join("psql");
        fs::write(&dummy_bin, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&dummy_bin, fs::Permissions::from_mode(0o755)).unwrap();

        let bins = PgBinarySet {
            major_version: 17,
            bin_dir: bin_dir.clone(),
            initdb: dummy_bin.clone(),
            pg_ctl: pg_ctl_path,
            postgres: dummy_bin.clone(),
            psql: dummy_bin.clone(),
            pg_dump: dummy_bin.clone(),
            pg_restore: dummy_bin,
            pg_isready: pg_isready_path,
        };

        let sup = Arc::new(PgSupervisor::new(base.clone(), None));
        let sup_bg = Arc::clone(&sup);
        let bins_bg = bins.clone();
        let cluster_bg = cluster_dir.clone();
        let log_path = base.join("postgresql.log");

        let start_handle = std::thread::spawn(move || {
            let _lock = sup_bg.lifecycle_lock.lock().unwrap();
            let mut starting_guard = sup_bg
                .publish_starting_cluster_if_not_shutting_down(
                    bins_bg.pg_ctl.clone(),
                    cluster_bg.clone(),
                )
                .unwrap();
            let pw = SecretString::new("testpw123".to_string());
            let res = start_pg_cluster_cancellable(
                &bins_bg,
                &cluster_bg,
                &log_path,
                54399,
                &pw,
                Some(&sup_bg.shutting_down),
            );
            let stop_ok = res.is_ok();
            if !stop_ok {
                starting_guard.finish_rollback(true);
            } else {
                starting_guard.mark_committed();
            }
            res
        });

        let wait_deadline = Instant::now() + Duration::from_secs(2);
        let mut early_child_pid: Option<u32> = None;
        while Instant::now() < wait_deadline {
            if let Ok(raw) = fs::read_to_string(&early_child_pid_file)
                && let Ok(pid) = raw.trim().parse::<u32>()
            {
                early_child_pid = Some(pid);
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let early_child_pid = early_child_pid.expect("pg_ctl start must have spawned early child");
        assert!(
            is_unix_pid_alive(early_child_pid),
            "early child pid {early_child_pid} should be running before shutdown"
        );
        assert!(!cluster_dir.join("postmaster.pid").exists());

        let shutdown_started = Instant::now();
        sup.begin_shutdown();
        let rt = tokio::runtime::Runtime::new().unwrap();
        let stop_res = rt.block_on(sup.stop_pg17_bounded(Duration::from_secs(2)));
        let start_res = start_handle.join().unwrap();

        assert!(
            shutdown_started.elapsed() < Duration::from_secs(1),
            "cancellable pg_ctl start must abort promptly, took {:?}",
            shutdown_started.elapsed()
        );
        assert!(stop_res.is_ok(), "stop_pg17_bounded must succeed: {stop_res:?}");
        assert!(
            start_res.unwrap_err().contains("shutting down"),
            "stalled pg_ctl start must return shutting down error"
        );
        assert!(!sup.is_running());
        assert!(!launched_flag.exists(), "postgres launch must never proceed after shutdown");
        assert!(!cluster_dir.join("postmaster.pid").exists());
        assert!(
            !is_unix_pid_alive(early_child_pid),
            "process-group kill must terminate early child pid {early_child_pid} before postmaster.pid exists"
        );

        let _ = send_unix_pid_signal(early_child_pid, 9);
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn force_kill_detached_postgres_distinguishes_prefix_space_data_dir() {
        use super::{
            force_kill_detached_postgres_for_cluster, is_unix_pid_alive, send_unix_pid_signal,
        };
        use std::process::Command;
        use std::time::Duration;

        assert!(
            Command::new("node").arg("--version").output().is_ok(),
            "node must be available to spawn detached mock postgres processes"
        );

        let base = temp_dir("prefix-space-pg");
        let exact_cluster = base.join("cluster");
        let backup_cluster = base.join("cluster backup");
        fs::create_dir_all(&exact_cluster).unwrap();
        fs::create_dir_all(&backup_cluster).unwrap();

        let fake_postgres = compile_mock_postgres_binary(&base);
        let spawn_script = base.join("spawn-two.mjs");
        let exact_pid_file = base.join("exact.pid");
        let backup_pid_file = base.join("backup.pid");
        fs::write(
            &spawn_script,
            format!(
                r#"
import fs from "node:fs";
import {{ spawn }} from "node:child_process";

const exact = spawn({fake_pg}, ["-D", {exact_dir}, "30"], {{
  detached: true,
  stdio: "ignore",
}});
exact.unref();
fs.writeFileSync({exact_pid}, String(exact.pid ?? ""));

const backup = spawn({fake_pg}, ["-D", {backup_dir}, "30"], {{
  detached: true,
  stdio: "ignore",
}});
backup.unref();
fs.writeFileSync({backup_pid}, String(backup.pid ?? ""));
"#,
                fake_pg = serde_json::to_string(&fake_postgres.to_string_lossy()).unwrap(),
                exact_dir = serde_json::to_string(&exact_cluster.to_string_lossy()).unwrap(),
                backup_dir = serde_json::to_string(&backup_cluster.to_string_lossy()).unwrap(),
                exact_pid = serde_json::to_string(&exact_pid_file.to_string_lossy()).unwrap(),
                backup_pid = serde_json::to_string(&backup_pid_file.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();

        let spawn_status = Command::new("node").arg(&spawn_script).status().unwrap();
        assert!(spawn_status.success());

        let exact_pid: u32 = fs::read_to_string(&exact_pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let backup_pid: u32 = fs::read_to_string(&backup_pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();

        struct KillPidsGuard(Vec<u32>, PathBuf);
        impl Drop for KillPidsGuard {
            fn drop(&mut self) {
                for &pid in &self.0 {
                    let _ = send_unix_pid_signal(pid, 9);
                }
                let _ = fs::remove_dir_all(&self.1);
            }
        }
        let _cleanup = KillPidsGuard(vec![exact_pid, backup_pid], base.clone());

        assert!(is_unix_pid_alive(exact_pid));
        assert!(is_unix_pid_alive(backup_pid));

        let killed = force_kill_detached_postgres_for_cluster(
            &exact_cluster,
            Duration::from_millis(50),
        );
        assert!(killed, "exact cluster postgres pid {exact_pid} must be matched and killed");
        assert!(
            !is_unix_pid_alive(exact_pid),
            "exact cluster postgres pid {exact_pid} must no longer be alive"
        );
        assert!(
            is_unix_pid_alive(backup_pid),
            "prefix-matching 'cluster backup' postgres pid {backup_pid} must remain untouched"
        );
    }

    #[cfg(unix)]
    #[test]
    fn force_kill_postmaster_rejects_stale_pidfile_pointing_to_other_cluster_postgres() {
        use super::{force_kill_postmaster_from_pidfile, is_unix_pid_alive, send_unix_pid_signal};
        use std::process::{Command, Stdio};
        use std::time::Duration;

        let base = temp_dir("stale-pidfile-other-pg");
        let target_cluster = base.join("target-cluster");
        let other_cluster = base.join("other-cluster");
        fs::create_dir_all(&target_cluster).unwrap();
        fs::create_dir_all(&other_cluster).unwrap();

        let fake_postgres = compile_mock_postgres_binary(&base);
        let pg_out = Command::new("/bin/sh")
            .args([
                "-c",
                "\"$1\" -D \"$2\" 30 >/dev/null 2>&1 & echo $!",
                "sh",
                fake_postgres.to_str().unwrap(),
                other_cluster.to_str().unwrap(),
            ])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .unwrap();
        let other_pid: u32 = String::from_utf8_lossy(&pg_out.stdout)
            .trim()
            .parse()
            .unwrap();

        struct CleanupGuard(u32, PathBuf);
        impl Drop for CleanupGuard {
            fn drop(&mut self) {
                let _ = send_unix_pid_signal(self.0, 9);
                let _ = fs::remove_dir_all(&self.1);
            }
        }
        let _cleanup = CleanupGuard(other_pid, base.clone());

        assert!(is_unix_pid_alive(other_pid));

        // Stale postmaster.pid in `target_cluster` claims `other_pid` belongs to `target_cluster`,
        // but `other_pid`'s live kernel argv[] has `-D other_cluster`. Must fail closed!
        fs::write(
            target_cluster.join("postmaster.pid"),
            format!("{other_pid}\n{}\n", target_cluster.display()),
        )
        .unwrap();

        assert!(
            !force_kill_postmaster_from_pidfile(&target_cluster, Duration::ZERO),
            "must refuse to kill another cluster's postgres process when argv[] disagrees with pidfile"
        );
        assert!(
            is_unix_pid_alive(other_pid),
            "other cluster's postgres pid {other_pid} must stay alive"
        );
    }

    #[test]
    fn inspect_pg_cluster_state_distinguishes_absent_pg17_older_versions_and_unreadable_dir() {
        use super::{PgClusterState, PgSupervisor, has_initialized_pg_cluster, inspect_pg_cluster_state};
        use std::time::{SystemTime, UNIX_EPOCH};

        let base = std::env::temp_dir().join(format!(
            "oe-pg-inspect-state-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&base).unwrap();

        // 1. Empty directory -> Absent
        assert_eq!(
            inspect_pg_cluster_state(&base).unwrap(),
            PgClusterState::Absent
        );
        assert!(!has_initialized_pg_cluster(&base));

        // 2. Non-target PG16 cluster -> Initialized with other_versions=["pg16"]
        let pg16_cluster = base.join("pg16").join("cluster");
        fs::create_dir_all(&pg16_cluster).unwrap();
        fs::write(pg16_cluster.join("PG_VERSION"), "16\n").unwrap();
        assert_eq!(
            inspect_pg_cluster_state(&base).unwrap(),
            PgClusterState::Initialized {
                has_target_pg17: false,
                other_versions: vec!["pg16".to_string()],
            }
        );
        assert!(has_initialized_pg_cluster(&base));
        assert!(PgSupervisor::new(base.clone(), None).is_initialized());

        // 3. Target PG17 cluster alongside PG16 -> Initialized with has_target_pg17=true
        let pg17_cluster = base.join("pg17").join("cluster");
        fs::create_dir_all(&pg17_cluster).unwrap();
        fs::write(pg17_cluster.join("PG_VERSION"), "17\n").unwrap();
        assert_eq!(
            inspect_pg_cluster_state(&base).unwrap(),
            PgClusterState::Initialized {
                has_target_pg17: true,
                other_versions: vec!["pg16".to_string()],
            }
        );

        // 4. Unreadable data directory must fail closed with Err (never Absent)
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let locked_dir = base.join("locked");
            fs::create_dir_all(&locked_dir).unwrap();
            fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o000)).unwrap();
            let is_root = unsafe { libc::geteuid() == 0 };
            if !is_root {
                assert!(inspect_pg_cluster_state(&locked_dir).is_err());
                assert!(has_initialized_pg_cluster(&locked_dir));
            }
            fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o700)).unwrap();
        }

        let _ = fs::remove_dir_all(&base);
    }
}
