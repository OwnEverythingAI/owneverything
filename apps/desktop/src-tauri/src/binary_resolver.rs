use std::env;
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Command;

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
    let output = Command::new(pg_ctl_path)
        .arg("--version")
        .output()
        .map_err(|e| PgBinaryError::ExecutionFailed {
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

#[cfg(test)]
pub mod test_support {
    use super::REQUIRED_PG_BINARIES;
    use std::fs;
    use std::path::{Path, PathBuf};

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
        PgBinaryError, ResolverEnvOverrides, parse_pg_major_version,
        resolve_pg_binaries_with_inputs, test_support::create_mock_pg_bin_dir,
    };
    use std::fs;
    use std::path::PathBuf;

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
}
