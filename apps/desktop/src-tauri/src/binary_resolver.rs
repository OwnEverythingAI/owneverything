use std::collections::{HashMap, HashSet};
use std::env;
use std::fmt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

#[cfg_attr(not(test), allow(dead_code))]
pub const REQUIRED_PG_BINARIES: &[&str] = &[
    "initdb",
    "pg_ctl",
    "postgres",
    "psql",
    "pg_dump",
    "pg_restore",
    "pg_isready",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgBinarySet {
    pub major_version: u32,
    pub bin_dir: PathBuf,
    pub initdb: PathBuf,
    pub pg_ctl: PathBuf,
    pub postgres: PathBuf,
    pub psql: PathBuf,
    pub pg_dump: PathBuf,
    pub pg_restore: PathBuf,
    pub pg_isready: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PgBinaryError {
    NotFound {
        major_version: u32,
        checked_paths: Vec<PathBuf>,
    },
    InvalidOverride {
        env_var: String,
        path: PathBuf,
        reason: String,
    },
    VersionMismatch {
        path: PathBuf,
        expected_major: u32,
        actual_major: Option<u32>,
        raw_output: String,
    },
    MissingRequiredBinary {
        bin_dir: PathBuf,
        binary_name: String,
    },
    ExecutionFailed {
        path: PathBuf,
        reason: String,
    },
}

impl fmt::Display for PgBinaryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound {
                major_version,
                checked_paths,
            } => write!(
                f,
                "PostgreSQL {major_version} binaries not found (checked {} path(s): {})",
                checked_paths.len(),
                checked_paths
                    .iter()
                    .map(|p| p.display().to_string())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            Self::InvalidOverride {
                env_var,
                path,
                reason,
            } => write!(
                f,
                "Invalid PostgreSQL binary override {env_var}='{}': {reason}",
                path.display()
            ),
            Self::VersionMismatch {
                path,
                expected_major,
                actual_major,
                raw_output,
            } => write!(
                f,
                "PostgreSQL version mismatch at '{}': expected major {expected_major}, got {:?} ({raw_output})",
                path.display(),
                actual_major
            ),
            Self::MissingRequiredBinary {
                bin_dir,
                binary_name,
            } => write!(
                f,
                "Required PostgreSQL binary '{binary_name}' missing in '{}'",
                bin_dir.display()
            ),
            Self::ExecutionFailed { path, reason } => write!(
                f,
                "Failed to execute '{}': {reason}",
                path.display()
            ),
        }
    }
}

impl std::error::Error for PgBinaryError {}

pub fn exe_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

/// Parses the major version integer from `pg_ctl --version` output,
/// e.g. `pg_ctl (PostgreSQL) 17.4` -> `Some(17)`, `18beta1` -> `Some(18)`.
pub fn parse_pg_major_version(version_output: &str) -> Option<u32> {
    let trimmed = version_output.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Find "(PostgreSQL)" token if present; otherwise inspect trailing whitespace-separated tokens.
    let tail = if let Some(idx) = trimmed.find("(PostgreSQL)") {
        trimmed[idx + "(PostgreSQL)".len()..].trim_start()
    } else {
        trimmed.split_whitespace().last().unwrap_or("")
    };

    let version_token = tail.split_whitespace().next()?;
    let digits: String = version_token
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<u32>().ok()
}

pub fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| (m.permissions().mode() & 0o111) != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn build_binary_set(major_version: u32, bin_dir: &Path) -> Result<PgBinarySet, PgBinaryError> {
    let resolve_one = |name: &str| -> Result<PathBuf, PgBinaryError> {
        let candidate = bin_dir.join(exe_name(name));
        if !is_executable_file(&candidate) {
            return Err(PgBinaryError::MissingRequiredBinary {
                bin_dir: bin_dir.to_path_buf(),
                binary_name: name.to_string(),
            });
        }
        Ok(candidate)
    };

    Ok(PgBinarySet {
        major_version,
        bin_dir: bin_dir.to_path_buf(),
        initdb: resolve_one("initdb")?,
        pg_ctl: resolve_one("pg_ctl")?,
        postgres: resolve_one("postgres")?,
        psql: resolve_one("psql")?,
        pg_dump: resolve_one("pg_dump")?,
        pg_restore: resolve_one("pg_restore")?,
        pg_isready: resolve_one("pg_isready")?,
    })
}

pub fn verify_pg_ctl_version(pg_ctl_path: &Path, expected_major: u32) -> Result<(), PgBinaryError> {
    let mut cmd = Command::new(pg_ctl_path);
    cmd.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let output = cmd.output().map_err(|e| PgBinaryError::ExecutionFailed {
        path: pg_ctl_path.to_path_buf(),
        reason: e.to_string(),
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(PgBinaryError::ExecutionFailed {
            path: pg_ctl_path.to_path_buf(),
            reason: if stderr.is_empty() {
                format!("exited with status {}", output.status)
            } else {
                stderr
            },
        });
    }

    let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let actual_major = parse_pg_major_version(&raw);
    if actual_major != Some(expected_major) {
        return Err(PgBinaryError::VersionMismatch {
            path: pg_ctl_path.to_path_buf(),
            expected_major,
            actual_major,
            raw_output: raw,
        });
    }
    Ok(())
}

pub fn validate_pg_bin_dir(
    bin_dir: &Path,
    expected_major: u32,
) -> Result<PgBinarySet, PgBinaryError> {
    let pg_ctl_path = bin_dir.join(exe_name("pg_ctl"));
    if !pg_ctl_path.is_file() {
        return Err(PgBinaryError::MissingRequiredBinary {
            bin_dir: bin_dir.to_path_buf(),
            binary_name: "pg_ctl".to_string(),
        });
    }
    verify_pg_ctl_version(&pg_ctl_path, expected_major)?;
    build_binary_set(expected_major, bin_dir)
}

#[derive(Debug, Default, Clone)]
pub struct ResolverEnvOverrides {
    pub pg17_bin_dir: Option<String>,
    pub pg_bin_dir: Option<String>,
    pub pg_prev_bin_dir: Option<String>,
    pub path_var: Option<String>,
}

impl ResolverEnvOverrides {
    pub fn from_process_env() -> Self {
        let non_empty = |key: &str| {
            env::var(key)
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        Self {
            pg17_bin_dir: non_empty("OWNEVERYTHING_PG17_BIN_DIR"),
            pg_bin_dir: non_empty("OWNEVERYTHING_PG_BIN_DIR"),
            pg_prev_bin_dir: non_empty("OWNEVERYTHING_PG_PREV_BIN_DIR"),
            path_var: non_empty("PATH"),
        }
    }
}

#[allow(unused_mut)]
pub fn system_pg_candidate_dirs(major_version: u32) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from(format!("/opt/homebrew/opt/postgresql@{major_version}/bin")),
        PathBuf::from(format!("/usr/local/opt/postgresql@{major_version}/bin")),
        PathBuf::from(format!("/usr/lib/postgresql/{major_version}/bin")),
    ];
    #[cfg(target_os = "windows")]
    {
        dirs.push(PathBuf::from(format!(
            r"C:\Program Files\PostgreSQL\{major_version}\bin"
        )));
    }
    dirs
}

pub fn resolve_pg_binaries(
    major_version: u32,
    resource_dir: Option<&Path>,
) -> Result<PgBinarySet, PgBinaryError> {
    let env_overrides = ResolverEnvOverrides::from_process_env();
    let system_dirs = system_pg_candidate_dirs(major_version);
    resolve_pg_binaries_with_inputs(
        major_version,
        resource_dir,
        &env_overrides,
        &system_dirs,
        false,
    )
}

pub fn resolve_pg_prev_binaries(
    old_major_version: u32,
    resource_dir: Option<&Path>,
) -> Result<PgBinarySet, PgBinaryError> {
    let env_overrides = ResolverEnvOverrides::from_process_env();
    let system_dirs = system_pg_candidate_dirs(old_major_version);
    resolve_pg_binaries_with_inputs(
        old_major_version,
        resource_dir,
        &env_overrides,
        &system_dirs,
        true,
    )
}

pub fn resolve_pg_binaries_with_inputs(
    major_version: u32,
    resource_dir: Option<&Path>,
    env_overrides: &ResolverEnvOverrides,
    system_dirs: &[PathBuf],
    prefer_prev_override: bool,
) -> Result<PgBinarySet, PgBinaryError> {
    let mut checked_paths: Vec<PathBuf> = Vec::new();

    // 1. Explicit env overrides (fail closed if set and invalid).
    let override_candidates: Vec<(&str, &Option<String>)> = if prefer_prev_override {
        vec![
            ("OWNEVERYTHING_PG_PREV_BIN_DIR", &env_overrides.pg_prev_bin_dir),
            ("OWNEVERYTHING_PG17_BIN_DIR", if major_version == 17 { &env_overrides.pg17_bin_dir } else { &None }),
            ("OWNEVERYTHING_PG_BIN_DIR", &env_overrides.pg_bin_dir),
        ]
    } else if major_version == 17 {
        vec![
            ("OWNEVERYTHING_PG17_BIN_DIR", &env_overrides.pg17_bin_dir),
            ("OWNEVERYTHING_PG_BIN_DIR", &env_overrides.pg_bin_dir),
        ]
    } else {
        vec![("OWNEVERYTHING_PG_BIN_DIR", &env_overrides.pg_bin_dir)]
    };

    for (var_name, val_opt) in override_candidates {
        if let Some(raw_dir) = val_opt {
            let dir = PathBuf::from(raw_dir);
            checked_paths.push(dir.clone());
            if !dir.is_dir() {
                return Err(PgBinaryError::InvalidOverride {
                    env_var: var_name.to_string(),
                    path: dir,
                    reason: "directory does not exist".to_string(),
                });
            }
            let pg_ctl_path = dir.join(exe_name("pg_ctl"));
            if !pg_ctl_path.is_file() {
                return Err(PgBinaryError::InvalidOverride {
                    env_var: var_name.to_string(),
                    path: dir,
                    reason: "pg_ctl executable not found in override directory".to_string(),
                });
            }
            return validate_pg_bin_dir(&dir, major_version);
        }
    }

    // 2. Bundled Tauri resource directory (<resource_dir>/postgres/<major>/bin).
    if let Some(res_dir) = resource_dir {
        let bundled_bin = res_dir
            .join("postgres")
            .join(major_version.to_string())
            .join("bin");
        checked_paths.push(bundled_bin.clone());
        if bundled_bin.is_dir() {
            return validate_pg_bin_dir(&bundled_bin, major_version);
        }
    }

    // 3. System versioned directories.
    let mut last_mismatch: Option<PgBinaryError> = None;
    for sys_dir in system_dirs {
        checked_paths.push(sys_dir.clone());
        if !sys_dir.is_dir() {
            continue;
        }
        match validate_pg_bin_dir(sys_dir, major_version) {
            Ok(set) => return Ok(set),
            Err(err @ PgBinaryError::VersionMismatch { .. }) => {
                last_mismatch = Some(err);
            }
            Err(_) => {}
        }
    }

    // 4. PATH lookup.
    if let Some(path_var) = &env_overrides.path_var {
        for entry in env::split_paths(path_var) {
            if entry.as_os_str().is_empty() {
                continue;
            }
            checked_paths.push(entry.clone());
            let pg_ctl_path = entry.join(exe_name("pg_ctl"));
            if !pg_ctl_path.is_file() {
                continue;
            }
            match validate_pg_bin_dir(&entry, major_version) {
                Ok(set) => return Ok(set),
                Err(err @ PgBinaryError::VersionMismatch { .. }) => {
                    if last_mismatch.is_none() {
                        last_mismatch = Some(err);
                    }
                }
                Err(_) => {}
            }
        }
    }

    if let Some(mismatch) = last_mismatch {
        return Err(mismatch);
    }

    Err(PgBinaryError::NotFound {
        major_version,
        checked_paths,
    })
}

const LOGIN_SHELL_PATH_MARKER: &str = "__OE_PATH__";
const ALLOWED_LOGIN_SHELLS: &[&str] = &["/bin/zsh", "/bin/bash", "/bin/sh"];
const KNOWN_PROVIDER_IDS: &[&str] = &["codex", "agy", "gemini", "claude", "ollama", "openclaw"];

static CACHED_LOGIN_SHELL_PATH: OnceLock<Option<String>> = OnceLock::new();

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BinaryResolveError {
    InvalidProviderId {
        provider_id: String,
    },
    InvalidOverride {
        provider_id: String,
        path: PathBuf,
        reason: String,
    },
    #[cfg_attr(not(test), allow(dead_code))]
    NotFound {
        provider_id: String,
        checked_dirs: Vec<PathBuf>,
    },
}

impl fmt::Display for BinaryResolveError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidProviderId { provider_id } => {
                write!(f, "Unsupported provider identifier '{provider_id}'")
            }
            Self::InvalidOverride {
                provider_id,
                path,
                reason,
            } => write!(
                f,
                "Invalid binary override for '{provider_id}' at '{}': {reason}",
                path.display()
            ),
            Self::NotFound {
                provider_id,
                checked_dirs,
            } => write!(
                f,
                "Provider binary '{provider_id}' not found (checked {} directory(s) on PATH)",
                checked_dirs.len()
            ),
        }
    }
}

impl std::error::Error for BinaryResolveError {}

pub fn validate_provider_id(provider_id: &str) -> Result<&str, BinaryResolveError> {
    let trimmed = provider_id.trim();
    if KNOWN_PROVIDER_IDS.contains(&trimmed) {
        Ok(trimmed)
    } else {
        Err(BinaryResolveError::InvalidProviderId {
            provider_id: provider_id.to_string(),
        })
    }
}

pub fn validate_override_binary_path(
    provider_id: &str,
    raw_path: &Path,
) -> Result<PathBuf, BinaryResolveError> {
    let raw_str = raw_path.as_os_str().to_string_lossy();
    if raw_str.trim().is_empty() {
        return Err(BinaryResolveError::InvalidOverride {
            provider_id: provider_id.to_string(),
            path: raw_path.to_path_buf(),
            reason: "path must not be empty".to_string(),
        });
    }
    if !raw_path.is_absolute() {
        return Err(BinaryResolveError::InvalidOverride {
            provider_id: provider_id.to_string(),
            path: raw_path.to_path_buf(),
            reason: "override path must be absolute".to_string(),
        });
    }
    if raw_path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(BinaryResolveError::InvalidOverride {
            provider_id: provider_id.to_string(),
            path: raw_path.to_path_buf(),
            reason: "path traversal ('..') is not allowed".to_string(),
        });
    }
    let canonical = std::fs::canonicalize(raw_path).map_err(|e| BinaryResolveError::InvalidOverride {
        provider_id: provider_id.to_string(),
        path: raw_path.to_path_buf(),
        reason: format!("failed to resolve override path: {e}"),
    })?;
    if canonical
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(BinaryResolveError::InvalidOverride {
            provider_id: provider_id.to_string(),
            path: raw_path.to_path_buf(),
            reason: "canonical path traversal is not allowed".to_string(),
        });
    }
    if !canonical.is_file() {
        return Err(BinaryResolveError::InvalidOverride {
            provider_id: provider_id.to_string(),
            path: canonical,
            reason: "path must be a regular file".to_string(),
        });
    }
    if !is_executable_file(&canonical) {
        return Err(BinaryResolveError::InvalidOverride {
            provider_id: provider_id.to_string(),
            path: canonical,
            reason: "file is not executable".to_string(),
        });
    }
    Ok(canonical)
}

pub fn extract_login_shell_path_marker(output: &str) -> Option<String> {
    let start = output.find(LOGIN_SHELL_PATH_MARKER)?;
    let rest = &output[start + LOGIN_SHELL_PATH_MARKER.len()..];
    let end = rest.find(LOGIN_SHELL_PATH_MARKER)?;
    let extracted = rest[..end].trim();
    if extracted.is_empty() {
        None
    } else {
        Some(extracted.to_string())
    }
}

pub fn select_allowed_login_shell(shell_env: Option<&str>) -> Option<PathBuf> {
    if let Some(candidate) = shell_env.map(str::trim).filter(|s| !s.is_empty())
        && ALLOWED_LOGIN_SHELLS.contains(&candidate)
        && Path::new(candidate).is_file()
    {
        return Some(PathBuf::from(candidate));
    }
    for fallback in ALLOWED_LOGIN_SHELLS {
        let path = Path::new(fallback);
        if path.is_file() {
            return Some(path.to_path_buf());
        }
    }
    None
}

pub fn merge_path_entries(
    login_shell_path: Option<&str>,
    existing_path: Option<&str>,
    home_dir: Option<&Path>,
) -> Option<String> {
    let mut ordered: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    let mut push_entry = |entry: PathBuf| {
        if entry.as_os_str().is_empty() {
            return;
        }
        if seen.insert(entry.clone()) {
            ordered.push(entry);
        }
    };

    if let Some(raw) = login_shell_path {
        for entry in env::split_paths(raw) {
            push_entry(entry);
        }
    }
    if let Some(raw) = existing_path {
        for entry in env::split_paths(raw) {
            push_entry(entry);
        }
    }

    #[cfg(unix)]
    {
        push_entry(PathBuf::from("/opt/homebrew/bin"));
        push_entry(PathBuf::from("/usr/local/bin"));
    }
    if let Some(home) = home_dir
        && !home.as_os_str().is_empty()
    {
        push_entry(home.join(".local").join("bin"));
    }

    if ordered.is_empty() {
        return None;
    }
    env::join_paths(ordered)
        .ok()
        .map(|os| os.to_string_lossy().into_owned())
}

#[cfg(unix)]
unsafe extern "C" {
    fn kill(pid: std::ffi::c_int, sig: std::ffi::c_int) -> std::ffi::c_int;
}

#[cfg(unix)]
fn kill_probe_process_group(child: &mut std::process::Child) {
    let pid = child.id();
    if pid > 0 && pid <= i32::MAX as u32 {
        // SAFETY: Child was spawned with `process_group(0)`, so `-pid` targets its process group.
        unsafe {
            let _ = kill(-(pid as i32), 9);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(unix)]
fn run_shell_path_probe(shell: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;

    let mut cmd = Command::new(shell);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0);
    let mut child = cmd.spawn().ok()?;

    let stdout_pipe = child.stdout.take();
    let reader_handle = std::thread::spawn(move || {
        const MAX_PROBE_STDOUT: usize = 256 * 1024;
        let mut buf = Vec::new();
        if let Some(pipe) = stdout_pipe {
            let _ = pipe.take(MAX_PROBE_STDOUT as u64).read_to_end(&mut buf);
        }
        buf
    });

    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_status)) => {
                // Ensure any background grandchild spawned by an interactive rc file cannot hold stdout open.
                let wait_deadline = Instant::now() + Duration::from_millis(100);
                while !reader_handle.is_finished() && Instant::now() < wait_deadline {
                    std::thread::sleep(Duration::from_millis(5));
                }
                if !reader_handle.is_finished() {
                    kill_probe_process_group(&mut child);
                }
                let bytes = reader_handle.join().unwrap_or_default();
                let stdout = String::from_utf8_lossy(&bytes);
                return extract_login_shell_path_marker(&stdout);
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    kill_probe_process_group(&mut child);
                    let _ = reader_handle.join();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                kill_probe_process_group(&mut child);
                let _ = reader_handle.join();
                return None;
            }
        }
    }
}

#[cfg(unix)]
fn probe_login_shell_path(shell: &Path, timeout: Duration) -> Option<String> {
    const PROBE_CMD: &str = "printf \"__OE_PATH__%s__OE_PATH__\" \"$PATH\"";
    run_shell_path_probe(shell, &["-l", "-i", "-c", PROBE_CMD], timeout)
        .or_else(|| run_shell_path_probe(shell, &["-l", "-c", PROBE_CMD], timeout))
}

pub fn resolve_login_shell_path_uncached() -> Option<String> {
    let existing_path = env::var("PATH").ok();
    let home_dir = env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from);

    #[cfg(unix)]
    let login_path = {
        let shell_env = env::var("SHELL").ok();
        select_allowed_login_shell(shell_env.as_deref())
            .and_then(|shell| probe_login_shell_path(&shell, Duration::from_secs(2)))
    };
    #[cfg(not(unix))]
    let login_path: Option<String> = None;

    merge_path_entries(
        login_path.as_deref(),
        existing_path.as_deref(),
        home_dir.as_deref(),
    )
}

pub fn resolve_login_shell_path() -> Option<String> {
    CACHED_LOGIN_SHELL_PATH
        .get_or_init(resolve_login_shell_path_uncached)
        .clone()
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn resolve_provider_binary(
    provider_id: &str,
    overrides: &HashMap<String, PathBuf>,
    resolved_path: &str,
) -> Result<PathBuf, BinaryResolveError> {
    let valid_id = validate_provider_id(provider_id)?;

    if let Some(override_path) = overrides.get(valid_id) {
        return validate_override_binary_path(valid_id, override_path);
    }

    let bin_name = exe_name(valid_id);
    let mut checked_dirs = Vec::new();
    for dir in env::split_paths(resolved_path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        checked_dirs.push(dir.clone());
        let candidate = dir.join(&bin_name);
        if is_executable_file(&candidate) {
            return Ok(candidate);
        }
    }

    Err(BinaryResolveError::NotFound {
        provider_id: valid_id.to_string(),
        checked_dirs,
    })
}

#[cfg(test)]
pub mod test_support {
    use super::REQUIRED_PG_BINARIES;
    use std::fs;
    use std::path::{Path, PathBuf};

    #[allow(unused_variables)]
    pub fn create_mock_pg_bin_dir(root: &Path, major_version: u32) -> PathBuf {
        let bin_dir = root.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        for name in REQUIRED_PG_BINARIES {
            let path = bin_dir.join(super::exe_name(name));
            #[cfg(unix)]
            {
                let script = if *name == "pg_ctl" {
                    format!(
                        "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo \"pg_ctl (PostgreSQL) {major_version}.4\"\n  exit 0\nfi\nexit 0\n"
                    )
                } else {
                    format!("#!/bin/sh\necho \"{name} (PostgreSQL) {major_version}.4\"\nexit 0\n")
                };
                fs::write(&path, script).unwrap();
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            }
            #[cfg(windows)]
            {
                fs::write(&path, "").unwrap();
            }
        }
        bin_dir
    }
}

#[cfg(test)]
mod tests {
    use super::{
        BinaryResolveError, PgBinaryError, ResolverEnvOverrides, extract_login_shell_path_marker,
        merge_path_entries, parse_pg_major_version, resolve_pg_binaries_with_inputs,
        resolve_provider_binary, select_allowed_login_shell, test_support::create_mock_pg_bin_dir,
        validate_override_binary_path,
    };
    use std::collections::HashMap;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "oe-binres-{label}-{}-{}",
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
    fn parses_postgresql_major_version_strings() {
        assert_eq!(parse_pg_major_version("pg_ctl (PostgreSQL) 17.4"), Some(17));
        assert_eq!(
            parse_pg_major_version("pg_ctl (PostgreSQL) 17.0 (Homebrew)"),
            Some(17)
        );
        assert_eq!(
            parse_pg_major_version("pg_ctl (PostgreSQL) 18beta1"),
            Some(18)
        );
        assert_eq!(
            parse_pg_major_version("pg_ctl (PostgreSQL) 16.6"),
            Some(16)
        );
        assert_eq!(parse_pg_major_version(""), None);
        assert_eq!(parse_pg_major_version("unknown binary"), None);
    }

    #[cfg(unix)]
    #[test]
    fn resolves_env_override_and_fails_closed_on_invalid_or_mismatched_override() {
        let base = temp_dir("override");
        let pg17_dir = create_mock_pg_bin_dir(&base.join("pg17"), 17);
        let pg16_dir = create_mock_pg_bin_dir(&base.join("pg16"), 16);
        let empty_dir = base.join("empty");
        fs::create_dir_all(&empty_dir).unwrap();

        // Valid OWNEVERYTHING_PG17_BIN_DIR wins over everything
        let env = ResolverEnvOverrides {
            pg17_bin_dir: Some(pg17_dir.to_string_lossy().into_owned()),
            pg_bin_dir: Some(pg16_dir.to_string_lossy().into_owned()),
            ..Default::default()
        };
        let resolved = resolve_pg_binaries_with_inputs(17, None, &env, &[], false).unwrap();
        assert_eq!(resolved.major_version, 17);
        assert_eq!(resolved.bin_dir, pg17_dir);

        // Existing override dir without pg_ctl fails closed
        let bad_env = ResolverEnvOverrides {
            pg17_bin_dir: Some(empty_dir.to_string_lossy().into_owned()),
            ..Default::default()
        };
        let err = resolve_pg_binaries_with_inputs(17, None, &bad_env, &[pg17_dir.clone()], false)
            .unwrap_err();
        assert!(matches!(err, PgBinaryError::InvalidOverride { .. }));

        // Override dir pointing to PG 16 while requesting PG 17 fails with VersionMismatch
        let mismatch_env = ResolverEnvOverrides {
            pg17_bin_dir: Some(pg16_dir.to_string_lossy().into_owned()),
            ..Default::default()
        };
        let err = resolve_pg_binaries_with_inputs(
            17,
            None,
            &mismatch_env,
            &[pg17_dir.clone()],
            false,
        )
        .unwrap_err();
        assert!(matches!(
            err,
            PgBinaryError::VersionMismatch {
                expected_major: 17,
                actual_major: Some(16),
                ..
            }
        ));

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn precedence_prefers_bundled_resource_dir_over_system_and_skips_wrong_path_versions() {
        let base = temp_dir("precedence");
        let res_dir = base.join("resources");
        let bundled_pg17 = create_mock_pg_bin_dir(&res_dir.join("postgres").join("17"), 17);
        let sys_pg17 = create_mock_pg_bin_dir(&base.join("homebrew-pg17"), 17);
        let path_pg15 = create_mock_pg_bin_dir(&base.join("path-pg15"), 15);
        let path_pg17 = create_mock_pg_bin_dir(&base.join("path-pg17"), 17);

        let path_joined = std::env::join_paths([&path_pg15, &path_pg17])
            .unwrap()
            .to_string_lossy()
            .into_owned();

        // 1. Resource dir beats system & PATH
        let env_with_path = ResolverEnvOverrides {
            path_var: Some(path_joined.clone()),
            ..Default::default()
        };
        let set = resolve_pg_binaries_with_inputs(
            17,
            Some(&res_dir),
            &env_with_path,
            &[sys_pg17.clone()],
            false,
        )
        .unwrap();
        assert_eq!(set.bin_dir, bundled_pg17);

        // 2. Without resource dir, system dir beats PATH
        let set = resolve_pg_binaries_with_inputs(
            17,
            None,
            &env_with_path,
            &[sys_pg17.clone()],
            false,
        )
        .unwrap();
        assert_eq!(set.bin_dir, sys_pg17);

        // 3. Without resource/system, PATH skips PG 15 and finds PG 17
        let set = resolve_pg_binaries_with_inputs(17, None, &env_with_path, &[], false).unwrap();
        assert_eq!(set.bin_dir, path_pg17);

        // 4. Missing PG 18 returns VersionMismatch or NotFound with checked_paths
        let err = resolve_pg_binaries_with_inputs(
            18,
            None,
            &ResolverEnvOverrides::default(),
            &[base.join("nonexistent")],
            false,
        )
        .unwrap_err();
        assert!(matches!(
            err,
            PgBinaryError::NotFound {
                major_version: 18,
                ..
            }
        ));

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn resolves_pg18_with_pg_bin_dir_even_when_prev_bin_dir_is_set_to_pg17() {
        let base = temp_dir("simultaneous-prev-and-target");
        let pg17_dir = create_mock_pg_bin_dir(&base.join("pg17"), 17);
        let pg18_dir = create_mock_pg_bin_dir(&base.join("pg18"), 18);

        let env = ResolverEnvOverrides {
            pg_prev_bin_dir: Some(pg17_dir.to_string_lossy().into_owned()),
            pg_bin_dir: Some(pg18_dir.to_string_lossy().into_owned()),
            ..Default::default()
        };

        let target = resolve_pg_binaries_with_inputs(18, None, &env, &[], false).unwrap();
        assert_eq!(target.major_version, 18);
        assert_eq!(target.bin_dir, pg18_dir);

        let prev = resolve_pg_binaries_with_inputs(17, None, &env, &[], true).unwrap();
        assert_eq!(prev.major_version, 17);
        assert_eq!(prev.bin_dir, pg17_dir);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn extracts_login_shell_path_marker_ignoring_rc_banner_noise() {
        let noisy = "Welcome to zsh\n__OE_PATH__/opt/homebrew/bin:/usr/bin:/bin__OE_PATH__\nbye\n";
        assert_eq!(
            extract_login_shell_path_marker(noisy),
            Some("/opt/homebrew/bin:/usr/bin:/bin".to_string())
        );
        assert_eq!(extract_login_shell_path_marker("no marker"), None);
        assert_eq!(
            extract_login_shell_path_marker("__OE_PATH__   __OE_PATH__"),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn selects_only_allowlisted_login_shells() {
        assert_eq!(
            select_allowed_login_shell(Some("/bin/sh")),
            Some(PathBuf::from("/bin/sh"))
        );
        // Untrusted $SHELL must not be executed; falls back to allowlisted shell
        let fallback = select_allowed_login_shell(Some("/tmp/evil-shell"));
        assert!(fallback.is_some());
        let fallback_str = fallback.unwrap().to_string_lossy().into_owned();
        assert!(matches!(
            fallback_str.as_str(),
            "/bin/zsh" | "/bin/bash" | "/bin/sh"
        ));
    }

    #[test]
    fn merges_and_deduplicates_paths_preserving_precedence_and_fallbacks() {
        let login_path = std::env::join_paths([
            Path::new("/Users/dev/.nvm/bin"),
            Path::new("/opt/homebrew/bin"),
            Path::new("/usr/bin"),
        ])
        .unwrap()
        .to_string_lossy()
        .into_owned();
        let existing_path = std::env::join_paths([
            Path::new("/usr/bin"),
            Path::new("/bin"),
            Path::new("/usr/local/bin"),
        ])
        .unwrap()
        .to_string_lossy()
        .into_owned();
        let merged = merge_path_entries(
            Some(&login_path),
            Some(&existing_path),
            Some(Path::new("/Users/dev")),
        )
        .unwrap();
        let parts: Vec<PathBuf> = std::env::split_paths(&merged).collect();
        assert_eq!(
            parts,
            vec![
                PathBuf::from("/Users/dev/.nvm/bin"),
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/bin"),
                PathBuf::from("/bin"),
                PathBuf::from("/usr/local/bin"),
                Path::new("/Users/dev").join(".local").join("bin"),
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolves_provider_binary_and_rejects_invalid_or_traversing_overrides() {
        use std::os::unix::fs::PermissionsExt;

        let base = temp_dir("provider-bin");
        let bin_dir = base.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();

        let path_codex = bin_dir.join("codex");
        fs::write(&path_codex, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&path_codex, fs::Permissions::from_mode(0o755)).unwrap();

        let override_codex = base.join("custom-codex");
        fs::write(&override_codex, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&override_codex, fs::Permissions::from_mode(0o755)).unwrap();

        let non_exec = base.join("non-exec-codex");
        fs::write(&non_exec, "not executable").unwrap();
        fs::set_permissions(&non_exec, fs::Permissions::from_mode(0o644)).unwrap();

        let resolved_path = bin_dir.to_string_lossy().into_owned();

        // 1. Falls back to resolved PATH when no override is configured
        let found = resolve_provider_binary("codex", &HashMap::new(), &resolved_path).unwrap();
        assert_eq!(found, path_codex);

        // 2. Valid override takes precedence over PATH and canonicalizes symlinks
        let symlink_codex = base.join("codex-symlink");
        std::os::unix::fs::symlink(&override_codex, &symlink_codex).unwrap();
        let mut overrides = HashMap::new();
        overrides.insert("codex".to_string(), symlink_codex.clone());
        let found_override = resolve_provider_binary("codex", &overrides, &resolved_path).unwrap();
        assert_eq!(found_override, fs::canonicalize(&override_codex).unwrap());

        // 2b. Relative override path fails closed
        let mut rel_overrides = HashMap::new();
        rel_overrides.insert("codex".to_string(), PathBuf::from("./custom-codex"));
        let err = resolve_provider_binary("codex", &rel_overrides, &resolved_path).unwrap_err();
        assert!(matches!(err, BinaryResolveError::InvalidOverride { .. }));

        // 3. Path traversal in override fails closed without falling back to PATH
        let traversing = bin_dir.join("..").join("custom-codex");
        let mut bad_overrides = HashMap::new();
        bad_overrides.insert("codex".to_string(), traversing);
        let err = resolve_provider_binary("codex", &bad_overrides, &resolved_path).unwrap_err();
        assert!(matches!(err, BinaryResolveError::InvalidOverride { .. }));

        // 4. Non-executable override fails closed
        let mut non_exec_overrides = HashMap::new();
        non_exec_overrides.insert("codex".to_string(), non_exec);
        let err =
            resolve_provider_binary("codex", &non_exec_overrides, &resolved_path).unwrap_err();
        assert!(matches!(err, BinaryResolveError::InvalidOverride { .. }));

        // 5. Directory override fails closed
        assert!(validate_override_binary_path("codex", &bin_dir).is_err());

        // 6. Unknown provider ID fails closed
        let err = resolve_provider_binary("../sh", &HashMap::new(), &resolved_path).unwrap_err();
        assert!(matches!(err, BinaryResolveError::InvalidProviderId { .. }));

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn shell_path_probe_kills_hanging_shell_on_timeout_without_leaking() {
        let start = std::time::Instant::now();
        let res = super::run_shell_path_probe(
            Path::new("/bin/sh"),
            &["-c", "sleep 30"],
            std::time::Duration::from_millis(100),
        );
        assert_eq!(res, None);
        assert!(
            start.elapsed() < std::time::Duration::from_secs(2),
            "hanging shell probe took too long: {:?}",
            start.elapsed()
        );
    }
}
