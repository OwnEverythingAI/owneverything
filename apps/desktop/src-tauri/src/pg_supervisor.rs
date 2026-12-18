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
use std::process::Command;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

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

pub fn has_initialized_pg_cluster(data_dir: &Path) -> bool {
    if pg_cluster_dir(data_dir, PG_TARGET_MAJOR)
        .join("PG_VERSION")
        .is_file()
    {
        return true;
    }
    let Ok(entries) = fs::read_dir(data_dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir()
            && path
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|n| n.starts_with("pg"))
            && path.join("cluster").join("PG_VERSION").is_file()
        {
            return true;
        }
    }
    false
}

/// Fails closed when an initialized cluster (`PG_VERSION`) already exists on disk
/// but any of the local Keychain secrets (`local:pg17:password`, `local:auth_secret`,
/// `local:agent_encryption_key`) is missing or invalid.
pub fn resolve_or_initialize_local_secrets(
    data_dir: &Path,
    token_store: &dyn TokenStore,
) -> Result<LocalSecrets, String> {
    if has_initialized_pg_cluster(data_dir) {
        return get_local_secrets(token_store)?.ok_or_else(|| {
            format!(
                "Existing local PostgreSQL cluster found in '{}', but local Keychain secrets are missing or incomplete; refusing to regenerate keys to prevent data loss",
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

pub(crate) fn pg_command(program: &Path) -> Command {
    let process_lc_all = env::var("LC_ALL").ok();
    let process_lang = env::var("LANG").ok();
    let (lc_all, lang) = resolve_pg_locale_env(process_lc_all.as_deref(), process_lang.as_deref());
    let mut cmd = Command::new(program);
    cmd.env("LC_ALL", lc_all).env("LANG", lang);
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

pub fn is_cluster_running(pg_ctl_path: &Path, cluster_dir: &Path) -> bool {
    if !cluster_dir.join("PG_VERSION").is_file() {
        return false;
    }
    pg_command(pg_ctl_path)
        .arg("-D")
        .arg(cluster_dir)
        .arg("status")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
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
    let stderr = String::from_utf8_lossy(&immediate.stderr);
    Err(format!("Failed to stop PostgreSQL cluster: {}", stderr.trim()))
}

pub fn start_pg_cluster(
    bins: &PgBinarySet,
    cluster_dir: &Path,
    log_path: &Path,
    port: u16,
    password: &SecretString,
) -> Result<(), String> {
    if is_cluster_running(&bins.pg_ctl, cluster_dir) {
        stop_pg_cluster(&bins.pg_ctl, cluster_dir)?;
    }

    let pg_opts = format!("-p {port} -h 127.0.0.1");
    let out = pg_command(&bins.pg_ctl)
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
        .env("PGPASSWORD", password.expose())
        .output()
        .map_err(|e| format!("Failed to execute pg_ctl start: {e}"))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("pg_ctl start failed: {}", stderr.trim()));
    }

    let port_str = port.to_string();
    let ready = pg_command(&bins.pg_isready)
        .args(["-h", "127.0.0.1", "-p", &port_str, "-U", PG_DEFAULT_ROLE])
        .env("PGPASSWORD", password.expose())
        .output()
        .map_err(|e| format!("Failed to execute pg_isready: {e}"))?;

    if !ready.status.success() {
        let _ = stop_pg_cluster(&bins.pg_ctl, cluster_dir);
        let stderr = String::from_utf8_lossy(&ready.stderr);
        return Err(format!("pg_isready check failed: {}", stderr.trim()));
    }

    Ok(())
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

pub struct PgSupervisor {
    data_dir: PathBuf,
    resource_dir: Option<PathBuf>,
    lifecycle_lock: Mutex<()>,
    active: Mutex<Option<ActivePgState>>,
}

impl PgSupervisor {
    pub fn new(data_dir: PathBuf, resource_dir: Option<PathBuf>) -> Self {
        Self {
            data_dir,
            resource_dir,
            lifecycle_lock: Mutex::new(()),
            active: Mutex::new(None),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn is_initialized(&self) -> bool {
        pg_cluster_dir(&self.data_dir, PG_TARGET_MAJOR)
            .join("PG_VERSION")
            .is_file()
    }

    pub fn snapshot(&self) -> PgRuntimeSnapshot {
        let guard = self.active.lock().ok();
        let (running, port, bin_dir) = match guard.as_deref() {
            Some(Some(st)) => (true, Some(st.port), Some(st.bin_dir.clone())),
            _ => (false, None, None),
        };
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
        let _lifecycle_guard = self
            .lifecycle_lock
            .lock()
            .map_err(|_| "PgSupervisor lifecycle lock poisoned".to_string())?;

        // Fast path if already running in this supervisor instance.
        if let Ok(guard) = self.active.lock()
            && let Some(ref st) = *guard
            && is_cluster_running(&st.pg_ctl_path, &st.cluster_dir)
        {
            return Ok(StartedPg17 {
                port: st.port,
                bin_dir: st.bin_dir.clone(),
                cluster_dir: st.cluster_dir.clone(),
                database_url: st.database_url.clone(),
            });
        }

        let secrets = resolve_or_initialize_local_secrets(&self.data_dir, token_store)?;

        // Run automated major-version upgrade hook before starting PG 17.
        pg_upgrade::run_auto_upgrade_if_needed(
            &self.data_dir,
            PG_TARGET_MAJOR,
            self.resource_dir.as_deref(),
            &secrets.pg_password,
        )?;

        let bins = resolve_pg_binaries(PG_TARGET_MAJOR, self.resource_dir.as_deref())
            .map_err(|e| e.to_string())?;
        let cluster_dir = pg_cluster_dir(&self.data_dir, PG_TARGET_MAJOR);
        let run_dir = pg_run_dir(&self.data_dir, PG_TARGET_MAJOR);

        ensure_cluster_initialized(&bins, &cluster_dir, &run_dir, &secrets.pg_password)?;

        let port = pick_free_localhost_port()?;
        let log_path = run_dir.join("postgresql.log");
        start_pg_cluster(&bins, &cluster_dir, &log_path, port, &secrets.pg_password)?;

        let finish_start = || -> Result<StartedPg17, String> {
            ensure_database_exists(&bins, port, &secrets.pg_password, PG_DEFAULT_DB)?;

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
            *guard = Some(ActivePgState {
                port,
                pg_ctl_path: bins.pg_ctl.clone(),
                bin_dir: bins.bin_dir.clone(),
                cluster_dir: cluster_dir.clone(),
                database_url: database_url.clone(),
            });

            Ok(StartedPg17 {
                port,
                bin_dir: bins.bin_dir.clone(),
                cluster_dir: cluster_dir.clone(),
                database_url,
            })
        };

        match finish_start() {
            Ok(started) => Ok(started),
            Err(err) => {
                let _ = stop_pg_cluster(&bins.pg_ctl, &cluster_dir);
                Err(err)
            }
        }
    }

    pub fn stop_pg17(&self) -> Result<(), String> {
        let _lifecycle_guard = self
            .lifecycle_lock
            .lock()
            .map_err(|_| "PgSupervisor lifecycle lock poisoned".to_string())?;
        self.stop_pg17_locked()
    }

    fn stop_pg17_locked(&self) -> Result<(), String> {
        let taken = self
            .active
            .lock()
            .map_err(|_| "PgSupervisor lock poisoned".to_string())?
            .take();

        if let Some(st) = taken {
            let res = stop_pg_cluster(&st.pg_ctl_path, &st.cluster_dir);
            drop(st.database_url);
            return res;
        }
        Ok(())
    }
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
}
