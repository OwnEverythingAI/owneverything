use crate::binary_resolver::{PgBinarySet, resolve_pg_binaries, resolve_pg_prev_binaries};
use crate::keychain::SecretString;
use crate::pg_supervisor::{
    PG_DEFAULT_DB, PG_DEFAULT_ROLE, ensure_database_exists, ensure_dir_0700,
    init_cluster_with_bins, is_cluster_running, pg_cluster_dir, pg_command, pg_run_dir,
    pg_version_dir, pick_free_localhost_port, set_file_0600, start_pg_cluster, stop_pg_cluster,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const UPGRADE_INCOMPLETE_MARKER: &str = ".upgrade-incomplete";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingUpgrade {
    pub old_major: u32,
    pub target_major: u32,
    pub old_dir: PathBuf,
    pub old_cluster: PathBuf,
    pub target_dir: PathBuf,
    pub target_cluster: PathBuf,
    pub has_incomplete_marker: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MigrationMarker {
    pub from_major: u32,
    pub to_major: u32,
    pub dump_path: String,
    pub migrated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpgradeReport {
    pub from_major: u32,
    pub to_major: u32,
    pub dump_path: PathBuf,
    pub marker_path: PathBuf,
}

/// RAII guard for a running `postgres` process started during major-version upgrade.
/// Unconditionally invokes `pg_ctl -D <clusterDir> -m fast -w stop` on Drop so
/// panics or mid-upgrade errors never leave an orphaned `postgres` process.
pub struct PgProcessGuard {
    pg_ctl_path: PathBuf,
    cluster_dir: PathBuf,
    active: bool,
}

impl PgProcessGuard {
    pub fn new(pg_ctl_path: PathBuf, cluster_dir: PathBuf) -> Self {
        Self {
            pg_ctl_path,
            cluster_dir,
            active: true,
        }
    }

    #[allow(dead_code)]
    pub fn is_active(&self) -> bool {
        self.active
    }

    pub fn stop(&mut self) -> Result<(), String> {
        if !self.active {
            return Ok(());
        }
        self.active = false;
        stop_pg_cluster(&self.pg_ctl_path, &self.cluster_dir)
    }

    #[allow(dead_code)]
    pub fn disarm(&mut self) {
        self.active = false;
    }
}

impl Drop for PgProcessGuard {
    fn drop(&mut self) {
        if self.active {
            self.active = false;
            let _ = stop_pg_cluster(&self.pg_ctl_path, &self.cluster_dir);
        }
    }
}

pub fn read_pg_version(cluster_dir: &Path) -> Result<u32, String> {
    let version_file = cluster_dir.join("PG_VERSION");
    let raw = fs::read_to_string(&version_file).map_err(|e| {
        format!(
            "Failed to read PG_VERSION at '{}': {e}",
            version_file.display()
        )
    })?;
    raw.trim()
        .parse::<u32>()
        .map_err(|e| format!("Invalid PG_VERSION '{}' in '{}': {e}", raw.trim(), version_file.display()))
}

pub fn detect_pending_upgrade(
    data_dir: &Path,
    target_major: u32,
) -> Result<Option<PendingUpgrade>, String> {
    if !data_dir.exists() {
        return Ok(None);
    }

    let target_dir = pg_version_dir(data_dir, target_major);
    let target_cluster = pg_cluster_dir(data_dir, target_major);
    let parent_incomplete_marker = target_dir.join(UPGRADE_INCOMPLETE_MARKER);
    let cluster_incomplete_marker = target_cluster.join(UPGRADE_INCOMPLETE_MARKER);
    let has_incomplete_marker =
        parent_incomplete_marker.is_file() || cluster_incomplete_marker.is_file();

    if target_cluster.exists() && !has_incomplete_marker {
        return Ok(None);
    }

    let entries = fs::read_dir(data_dir)
        .map_err(|e| format!("Failed to scan data directory '{}': {e}", data_dir.display()))?;

    let mut best_old: Option<(u32, PathBuf, PathBuf)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(suffix) = name.strip_prefix("pg") else {
            continue;
        };
        let Ok(dir_major) = suffix.parse::<u32>() else {
            continue;
        };
        if dir_major >= target_major {
            continue;
        }
        let old_cluster = path.join("cluster");
        if !old_cluster.join("PG_VERSION").is_file() {
            continue;
        }
        let parsed_major = read_pg_version(&old_cluster)?;
        if parsed_major >= target_major {
            continue;
        }
        if best_old
            .as_ref()
            .is_none_or(|(best_m, _, _)| parsed_major > *best_m)
        {
            best_old = Some((parsed_major, path, old_cluster));
        }
    }

    let Some((old_major, old_dir, old_cluster)) = best_old else {
        return Ok(None);
    };

    Ok(Some(PendingUpgrade {
        old_major,
        target_major,
        old_dir,
        old_cluster,
        target_dir,
        target_cluster,
        has_incomplete_marker,
    }))
}

pub fn run_auto_upgrade_if_needed(
    data_dir: &Path,
    target_major: u32,
    resource_dir: Option<&Path>,
    pg_password: &SecretString,
) -> Result<Option<UpgradeReport>, String> {
    let Some(pending) = detect_pending_upgrade(data_dir, target_major)? else {
        return Ok(None);
    };

    let old_bins =
        resolve_pg_prev_binaries(pending.old_major, resource_dir).map_err(|e| e.to_string())?;
    let new_bins =
        resolve_pg_binaries(pending.target_major, resource_dir).map_err(|e| e.to_string())?;

    let report = run_upgrade_with_bins(data_dir, &pending, &old_bins, &new_bins, pg_password)?;
    Ok(Some(report))
}

pub fn run_upgrade_with_bins(
    data_dir: &Path,
    pending: &PendingUpgrade,
    old_bins: &PgBinarySet,
    new_bins: &PgBinarySet,
    pg_password: &SecretString,
) -> Result<UpgradeReport, String> {
    if old_bins.major_version != pending.old_major {
        return Err(format!(
            "Old binary major version {} does not match PG_VERSION {}",
            old_bins.major_version, pending.old_major
        ));
    }
    if new_bins.major_version != pending.target_major {
        return Err(format!(
            "Target binary major version {} does not match target major {}",
            new_bins.major_version, pending.target_major
        ));
    }

    // Step 3: Clean up any interrupted partial target cluster without touching old_cluster.
    if pending.has_incomplete_marker && pending.target_cluster.exists() {
        fs::remove_dir_all(&pending.target_cluster).map_err(|e| {
            format!(
                "Failed to remove incomplete upgrade target '{}': {e}",
                pending.target_cluster.display()
            )
        })?;
    }

    // Step 4: Probe old_bins/pg_ctl status and stop any orphaned prior server first.
    if is_cluster_running(&old_bins.pg_ctl, &pending.old_cluster) {
        stop_pg_cluster(&old_bins.pg_ctl, &pending.old_cluster)?;
    }

    let old_run_dir = pg_run_dir(data_dir, pending.old_major);
    ensure_dir_0700(&old_run_dir)?;

    // Step 5: Start oldCluster on an ephemeral localhost port inside PgProcessGuard.
    let old_port = pick_free_localhost_port()?;
    let old_log = old_run_dir.join("upgrade-old.log");
    start_pg_cluster(
        old_bins,
        &pending.old_cluster,
        &old_log,
        old_port,
        pg_password,
    )?;
    let mut old_guard = PgProcessGuard::new(old_bins.pg_ctl.clone(), pending.old_cluster.clone());

    // Step 6: Run newBins/pg_dump into durable backup directory.
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let backup_dir = data_dir.join("pg-upgrade-backups").join(format!(
        "pg{}-to-pg{}-{now_secs}",
        pending.old_major, pending.target_major
    ));
    ensure_dir_0700(&backup_dir)?;
    let dump_path = backup_dir.join("upgrade.dump");

    let old_port_str = old_port.to_string();
    let dump_out = pg_command(&new_bins.pg_dump)
        .args([
            "--format=custom",
            "--no-owner",
            "--no-acl",
            "-h",
            "127.0.0.1",
            "-p",
            &old_port_str,
            "-U",
            PG_DEFAULT_ROLE,
            "-d",
            PG_DEFAULT_DB,
            "-f",
        ])
        .arg(&dump_path)
        .env("PGPASSWORD", pg_password.expose())
        .output()
        .map_err(|e| format!("Failed to invoke pg_dump during upgrade: {e}"))?;

    if !dump_out.status.success() {
        let stderr = String::from_utf8_lossy(&dump_out.stderr);
        return Err(format!("pg_dump failed during upgrade: {}", stderr.trim()));
    }

    // Step 7: Stop oldCluster cleanly via guard.
    old_guard.stop()?;

    // Step 8: Write .upgrade-incomplete marker in target_dir BEFORE invoking initdb,
    // so any crash during or after initdb cleanly retries on next startup.
    let target_run_dir = pg_run_dir(data_dir, pending.target_major);
    ensure_dir_0700(&pending.target_dir)?;
    ensure_dir_0700(&target_run_dir)?;

    let parent_incomplete_path = pending.target_dir.join(UPGRADE_INCOMPLETE_MARKER);
    fs::write(&parent_incomplete_path, format!("from=pg{}\n", pending.old_major))
        .map_err(|e| format!("Failed to write .upgrade-incomplete marker: {e}"))?;

    if let Err(err) =
        init_cluster_with_bins(new_bins, &pending.target_cluster, &target_run_dir, pg_password)
    {
        let _ = fs::remove_dir_all(&pending.target_cluster);
        return Err(err);
    }

    // Step 9: Start targetCluster inside PgProcessGuard, create DB, and run pg_restore.
    let new_port = pick_free_localhost_port()?;
    let new_log = target_run_dir.join("upgrade-new.log");
    start_pg_cluster(
        new_bins,
        &pending.target_cluster,
        &new_log,
        new_port,
        pg_password,
    )?;
    let mut new_guard =
        PgProcessGuard::new(new_bins.pg_ctl.clone(), pending.target_cluster.clone());

    ensure_database_exists(new_bins, new_port, pg_password, PG_DEFAULT_DB)?;

    let new_port_str = new_port.to_string();
    let restore_out = pg_command(&new_bins.pg_restore)
        .args([
            "--no-owner",
            "--no-acl",
            "--single-transaction",
            "-h",
            "127.0.0.1",
            "-p",
            &new_port_str,
            "-U",
            PG_DEFAULT_ROLE,
            "-d",
            PG_DEFAULT_DB,
        ])
        .arg(&dump_path)
        .env("PGPASSWORD", pg_password.expose())
        .output()
        .map_err(|e| format!("Failed to invoke pg_restore during upgrade: {e}"))?;

    if !restore_out.status.success() {
        let stderr = String::from_utf8_lossy(&restore_out.stderr);
        return Err(format!(
            "pg_restore failed during upgrade: {}",
            stderr.trim()
        ));
    }

    // Step 10: Stop targetCluster cleanly, remove .upgrade-incomplete, write migration marker.
    new_guard.stop()?;

    let cluster_incomplete_path = pending.target_cluster.join(UPGRADE_INCOMPLETE_MARKER);
    for marker_file in [&parent_incomplete_path, &cluster_incomplete_path] {
        if marker_file.exists() {
            fs::remove_file(marker_file)
                .map_err(|e| format!("Failed to remove .upgrade-incomplete marker: {e}"))?;
        }
    }

    let marker = MigrationMarker {
        from_major: pending.old_major,
        to_major: pending.target_major,
        dump_path: dump_path.to_string_lossy().into_owned(),
        migrated_at: now_secs.to_string(),
    };
    let marker_path = pending
        .old_dir
        .join(format!("migrated-to-pg{}.json", pending.target_major));
    let marker_json = serde_json::to_string_pretty(&marker)
        .map_err(|e| format!("Failed to serialize migration marker: {e}"))?;
    fs::write(&marker_path, marker_json)
        .map_err(|e| format!("Failed to write migration marker: {e}"))?;
    set_file_0600(&marker_path);

    Ok(UpgradeReport {
        from_major: pending.old_major,
        to_major: pending.target_major,
        dump_path,
        marker_path,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        PgProcessGuard, UPGRADE_INCOMPLETE_MARKER, detect_pending_upgrade, run_upgrade_with_bins,
    };
    use crate::binary_resolver::{
        REQUIRED_PG_BINARIES, ResolverEnvOverrides, exe_name, resolve_pg_binaries_with_inputs,
    };
    use crate::keychain::SecretString;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "oe-pgupg-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn create_recording_pg_bins(root: &Path, major: u32, log_file: &Path) -> PathBuf {
        let bin_dir = root.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let log_str = log_file.display().to_string();

        for name in REQUIRED_PG_BINARIES {
            let path = bin_dir.join(exe_name(name));
            let script = match *name {
                "pg_ctl" => format!(
                    "#!/bin/sh\n\
                     if [ \"$1\" = \"--version\" ]; then\n\
                       echo \"pg_ctl (PostgreSQL) {major}.4\"\n\
                       exit 0\n\
                     fi\n\
                     echo \"pg{major}:pg_ctl:$*\" >> \"{log_str}\"\n\
                     if [ \"$3\" = \"status\" ]; then\n\
                       exit 3\n\
                     fi\n\
                     exit 0\n"
                ),
                "initdb" => format!(
                    "#!/bin/sh\n\
                     echo \"pg{major}:initdb:$*\" >> \"{log_str}\"\n\
                     mkdir -p \"$2\"\n\
                     echo \"{major}\" > \"$2/PG_VERSION\"\n\
                     exit 0\n"
                ),
                "pg_dump" => format!(
                    "#!/bin/sh\n\
                     echo \"pg{major}:pg_dump:$*\" >> \"{log_str}\"\n\
                     prev=\"\"\n\
                     for arg in \"$@\"; do\n\
                       if [ \"$prev\" = \"-f\" ]; then\n\
                         echo \"PGDMP-MOCK\" > \"$arg\"\n\
                       fi\n\
                       prev=\"$arg\"\n\
                     done\n\
                     exit 0\n"
                ),
                "pg_restore" => format!(
                    "#!/bin/sh\n\
                     echo \"pg{major}:pg_restore:$*\" >> \"{log_str}\"\n\
                     exit 0\n"
                ),
                "psql" => format!(
                    "#!/bin/sh\n\
                     echo \"pg{major}:psql:$*\" >> \"{log_str}\"\n\
                     exit 0\n"
                ),
                _ => format!(
                    "#!/bin/sh\n\
                     echo \"pg{major}:{name}:$*\" >> \"{log_str}\"\n\
                     exit 0\n"
                ),
            };
            fs::write(&path, script).unwrap();
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        bin_dir
    }

    #[test]
    fn detects_pending_upgrade_and_incomplete_marker() {
        let base = temp_dir("detect");
        let data_dir = base.join("data");
        let pg16_cluster = data_dir.join("pg16").join("cluster");
        let pg17_cluster = data_dir.join("pg17").join("cluster");
        fs::create_dir_all(&pg16_cluster).unwrap();
        fs::write(pg16_cluster.join("PG_VERSION"), "16\n").unwrap();

        // Target absent -> upgrade pending
        let pending = detect_pending_upgrade(&data_dir, 17).unwrap().unwrap();
        assert_eq!(pending.old_major, 16);
        assert_eq!(pending.target_major, 17);
        assert!(!pending.has_incomplete_marker);

        // Target present & complete -> no upgrade
        fs::create_dir_all(&pg17_cluster).unwrap();
        fs::write(pg17_cluster.join("PG_VERSION"), "17\n").unwrap();
        assert!(detect_pending_upgrade(&data_dir, 17).unwrap().is_none());

        // Target has .upgrade-incomplete in cluster or parent target_dir -> retry pending
        fs::write(pg17_cluster.join(UPGRADE_INCOMPLETE_MARKER), "from=pg16\n").unwrap();
        let retry = detect_pending_upgrade(&data_dir, 17).unwrap().unwrap();
        assert!(retry.has_incomplete_marker);
        assert_eq!(retry.old_major, 16);

        fs::remove_file(pg17_cluster.join(UPGRADE_INCOMPLETE_MARKER)).unwrap();
        fs::write(
            data_dir.join("pg17").join(UPGRADE_INCOMPLETE_MARKER),
            "from=pg16\n",
        )
        .unwrap();
        let parent_retry = detect_pending_upgrade(&data_dir, 17).unwrap().unwrap();
        assert!(parent_retry.has_incomplete_marker);
        assert_eq!(parent_retry.old_major, 16);

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn pg_process_guard_stops_cluster_unconditionally_on_drop_and_unwind() {
        let base = temp_dir("guard");
        let log = base.join("calls.log");
        let bin_dir = base.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let cluster = base.join("cluster");
        fs::create_dir_all(&cluster).unwrap();
        fs::write(cluster.join("PG_VERSION"), "17\n").unwrap();

        let pg_ctl = bin_dir.join("pg_ctl");
        let script = format!(
            "#!/bin/sh\n\
             echo \"$*\" >> \"{}\"\n\
             if [ \"$3\" = \"status\" ]; then\n\
               exit 0\n\
             fi\n\
             exit 0\n",
            log.display()
        );
        fs::write(&pg_ctl, script).unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&pg_ctl, fs::Permissions::from_mode(0o755)).unwrap();

        let pg_ctl_clone = pg_ctl.clone();
        let cluster_clone = cluster.clone();
        let _ = std::panic::catch_unwind(move || {
            let _guard = PgProcessGuard::new(pg_ctl_clone, cluster_clone);
            panic!("boom mid-upgrade");
        });

        let logged = fs::read_to_string(&log).unwrap();
        assert!(logged.contains("status"));
        assert!(logged.contains("-m fast -w -t 15 stop"));

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn runs_end_to_end_upgrade_clearing_incomplete_marker_and_preserving_old_cluster() {
        let base = temp_dir("e2e");
        let data_dir = base.join("data");
        let old_cluster = data_dir.join("pg17").join("cluster");
        let target_cluster = data_dir.join("pg18").join("cluster");
        fs::create_dir_all(&old_cluster).unwrap();
        fs::write(old_cluster.join("PG_VERSION"), "17\n").unwrap();
        fs::write(old_cluster.join("preserve-me.txt"), "untouched").unwrap();

        // Simulate interrupted earlier pg18 attempt with .upgrade-incomplete
        fs::create_dir_all(&target_cluster).unwrap();
        fs::write(target_cluster.join("stale-partial-file"), "bad").unwrap();
        fs::write(target_cluster.join(UPGRADE_INCOMPLETE_MARKER), "from=pg17\n").unwrap();

        let log = base.join("upgrade-calls.log");
        let bin17 = create_recording_pg_bins(&base.join("bins17"), 17, &log);
        let bin18 = create_recording_pg_bins(&base.join("bins18"), 18, &log);

        let old_bins = resolve_pg_binaries_with_inputs(
            17,
            None,
            &ResolverEnvOverrides {
                pg17_bin_dir: Some(bin17.to_string_lossy().into_owned()),
                ..Default::default()
            },
            &[],
            false,
        )
        .unwrap();
        let new_bins = resolve_pg_binaries_with_inputs(
            18,
            None,
            &ResolverEnvOverrides {
                pg_bin_dir: Some(bin18.to_string_lossy().into_owned()),
                ..Default::default()
            },
            &[],
            false,
        )
        .unwrap();

        let pending = detect_pending_upgrade(&data_dir, 18).unwrap().unwrap();
        assert!(pending.has_incomplete_marker);

        let pw = SecretString::new("upgrade-secret-pw".to_string());
        let report = run_upgrade_with_bins(&data_dir, &pending, &old_bins, &new_bins, &pw).unwrap();

        assert_eq!(report.from_major, 17);
        assert_eq!(report.to_major, 18);
        assert!(report.dump_path.is_file());
        assert!(report.marker_path.is_file());
        assert!(!target_cluster.join("stale-partial-file").exists());
        assert!(!target_cluster.join(UPGRADE_INCOMPLETE_MARKER).exists());
        assert!(!data_dir.join("pg18").join(UPGRADE_INCOMPLETE_MARKER).exists());
        assert_eq!(
            fs::read_to_string(target_cluster.join("PG_VERSION"))
                .unwrap()
                .trim(),
            "18"
        );
        // Old cluster & backup remain intact
        assert_eq!(
            fs::read_to_string(old_cluster.join("preserve-me.txt")).unwrap(),
            "untouched"
        );
        let marker_raw = fs::read_to_string(&report.marker_path).unwrap();
        assert!(!marker_raw.contains("upgrade-secret-pw"));

        let calls = fs::read_to_string(&log).unwrap();
        assert!(calls.contains("pg18:pg_dump:--format=custom --no-owner --no-acl"));
        assert!(calls.contains("pg18:initdb:"));
        assert!(calls.contains("pg18:pg_restore:--no-owner --no-acl --single-transaction"));

        let _ = fs::remove_dir_all(&base);
    }
}
