use crate::binary_resolver::{
    exe_name, is_executable_file, resolve_login_shell_path, resolve_provider_binary,
    validate_provider_id,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, oneshot};

pub const SIDECAR_PROTOCOL_VERSION: u32 = 1;
pub const MAX_NDJSON_LINE_BYTES: usize = 8 * 1024 * 1024;
pub const SIDECAR_READY_TIMEOUT: Duration = Duration::from_secs(8);
pub const SIDECAR_INITIALIZE_TIMEOUT: Duration = Duration::from_secs(30);
const RESTART_BACKOFF_MS: [u64; 4] = [500, 1_000, 2_000, 5_000];
const MAX_RESTARTS_PER_WINDOW: usize = 5;
const RESTART_WINDOW: Duration = Duration::from_secs(60);

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarWorkspacePayload {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub token: String,
}

impl fmt::Debug for SidecarWorkspacePayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SidecarWorkspacePayload")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("base_url", &self.base_url)
            .field("token", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalCredentialsPayload {
    pub installation_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personal_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_password: Option<String>,
}

impl fmt::Debug for LocalCredentialsPayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LocalCredentialsPayload")
            .field("installation_id", &self.installation_id)
            .field(
                "personal_token",
                &self.personal_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("owner_email", &self.owner_email)
            .field(
                "owner_password",
                &self.owner_password.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

#[derive(Clone, Default)]
pub struct SidecarInitContext {
    pub app_data_dir: PathBuf,
    pub data_dir: PathBuf,
    pub provider_overrides: HashMap<String, String>,
    pub workspaces: Vec<SidecarWorkspacePayload>,
    pub granted_folders: Vec<String>,
    pub local_credentials: Option<LocalCredentialsPayload>,
    pub byok_credentials: HashMap<String, String>,
}

impl fmt::Debug for SidecarInitContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let redacted_byok: std::collections::BTreeMap<&str, &str> = self
            .byok_credentials
            .keys()
            .map(|k| (k.as_str(), "[REDACTED]"))
            .collect();
        f.debug_struct("SidecarInitContext")
            .field("app_data_dir", &self.app_data_dir)
            .field("data_dir", &self.data_dir)
            .field("provider_overrides", &self.provider_overrides)
            .field("workspaces", &self.workspaces)
            .field("granted_folders", &self.granted_folders)
            .field("local_credentials", &self.local_credentials)
            .field("byok_credentials", &redacted_byok)
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SidecarStatusPayload {
    pub status: String,
    pub generation: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restart_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidecarRpcError {
    pub code: Option<String>,
    pub message: String,
}

impl fmt::Display for SidecarRpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(code) = self.code.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
            let prefix = format!("[{code}]");
            if self.message.starts_with(&prefix) {
                write!(f, "{}", self.message)
            } else {
                write!(f, "{prefix} {}", self.message)
            }
        } else {
            write!(f, "{}", self.message)
        }
    }
}

impl std::error::Error for SidecarRpcError {}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum InboundMessage {
    Ready {
        #[serde(rename = "protocolVersion", default)]
        protocol_version: Option<u32>,
        #[allow(dead_code)]
        #[serde(default)]
        pid: u32,
        #[allow(dead_code)]
        #[serde(default)]
        capabilities: Vec<String>,
    },
    Response {
        id: String,
        ok: bool,
        #[serde(default)]
        result: Value,
        #[serde(default)]
        error: Option<String>,
        #[serde(default)]
        code: Option<String>,
    },
    Event {
        event: String,
        #[serde(default)]
        payload: Value,
    },
    StreamDelta {
        #[serde(rename = "threadId", default)]
        thread_id: Option<String>,
        #[serde(default)]
        payload: Value,
    },
    ThreadEvent {
        #[serde(rename = "threadId", default)]
        thread_id: Option<String>,
        #[serde(default)]
        payload: Value,
    },
    ActiveTurns {
        #[serde(default)]
        count: Option<usize>,
        #[serde(rename = "activeTurnsCount", default)]
        active_turns_count: Option<usize>,
    },
}

struct RunningSidecar {
    generation: u64,
    pid: Option<u32>,
    stdin: ChildStdin,
    child: Child,
    initialized: bool,
}

impl Drop for RunningSidecar {
    fn drop(&mut self) {
        if let Some(pid) = self.pid {
            send_signal_to_process_group(pid, 9);
        }
        let _ = self.child.start_kill();
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ChannelSubKey {
    generation: u64,
    subscription_id: String,
    thread_id: String,
}

struct PendingRpc {
    generation: u64,
    tx: oneshot::Sender<Result<Value, String>>,
}

pub type SidecarEventCallback = Arc<dyn Fn(String, Value) + Send + Sync>;
pub type SidecarInitContextProvider = Arc<dyn Fn() -> SidecarInitContext + Send + Sync>;
pub type ActiveTurnsCallback = Arc<dyn Fn(usize) + Send + Sync>;
type ReadySignalSlot = Arc<std::sync::Mutex<Option<oneshot::Sender<Result<(), String>>>>>;

#[derive(Default)]
struct RestartState {
    timestamps: VecDeque<Instant>,
    next_restart_at: Option<Instant>,
}

struct SidecarInner {
    script_path: PathBuf,
    resource_dir: Option<PathBuf>,
    provider_overrides: std::sync::Mutex<HashMap<String, String>>,
    init_context_provider: std::sync::Mutex<Option<SidecarInitContextProvider>>,
    active_turns_callback: std::sync::Mutex<Option<ActiveTurnsCallback>>,
    next_id: AtomicU64,
    next_generation: AtomicU64,
    active_generation: AtomicU64,
    active_turns: Arc<AtomicUsize>,
    shutting_down: AtomicBool,
    degraded: AtomicBool,
    restart_state: std::sync::Mutex<RestartState>,
    startup_lock: Mutex<()>,
    pending: Arc<Mutex<HashMap<String, PendingRpc>>>,
    channels: Arc<Mutex<HashMap<ChannelSubKey, tauri::ipc::Channel<Value>>>>,
    process: Arc<Mutex<Option<RunningSidecar>>>,
    on_event: SidecarEventCallback,
    ready_timeout: Duration,
    initialize_timeout: Duration,
    #[cfg(test)]
    restart_backoff_override: std::sync::Mutex<Option<Duration>>,
}

pub struct SidecarSupervisor {
    inner: Arc<SidecarInner>,
}

fn spawn_async<F>(fut: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(fut);
    } else {
        tauri::async_runtime::spawn(fut);
    }
}

#[cfg(unix)]
unsafe extern "C" {
    fn kill(pid: std::ffi::c_int, sig: std::ffi::c_int) -> std::ffi::c_int;
}

fn send_signal_to_process_group(pid: u32, sig: i32) {
    #[cfg(unix)]
    {
        if pid > 0 && pid <= i32::MAX as u32 {
            // SAFETY: Negative PID targets the child's isolated process group created via `process_group(0)`.
            let rc = unsafe { kill(-(pid as i32), sig as std::ffi::c_int) };
            if rc != 0 {
                // Fall back to signaling the direct process PID if group no longer exists.
                let _ = unsafe { kill(pid as i32, sig as std::ffi::c_int) };
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (pid, sig);
    }
}

async fn terminate_process_tree(pid: Option<u32>, child: &mut Child, grace: Duration) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }

    if let Some(raw_pid) = pid {
        send_signal_to_process_group(raw_pid, 15); // SIGTERM
    } else {
        let _ = child.start_kill();
    }

    if tokio::time::timeout(grace, child.wait()).await.is_ok() {
        return;
    }

    if let Some(raw_pid) = pid {
        send_signal_to_process_group(raw_pid, 9); // SIGKILL
    }
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
}

pub fn record_restart_attempt(timestamps: &mut VecDeque<Instant>, now: Instant) -> Option<Duration> {
    while let Some(&front) = timestamps.front() {
        if now.saturating_duration_since(front) >= RESTART_WINDOW {
            timestamps.pop_front();
        } else {
            break;
        }
    }
    if timestamps.len() >= MAX_RESTARTS_PER_WINDOW {
        return None;
    }
    let attempt_idx = timestamps.len();
    timestamps.push_back(now);
    let delay_ms = RESTART_BACKOFF_MS[attempt_idx.min(RESTART_BACKOFF_MS.len() - 1)];
    Some(Duration::from_millis(delay_ms))
}

async fn read_bounded_ndjson_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<Option<Result<Vec<u8>, usize>>> {
    let mut buf = Vec::new();
    let mut oversized = false;
    let mut total_len = 0usize;

    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if oversized {
                return Ok(Some(Err(total_len)));
            }
            if buf.is_empty() {
                return Ok(None);
            }
            return Ok(Some(Ok(buf)));
        }

        if let Some(newline_pos) = available.iter().position(|&b| b == b'\n') {
            let segment = &available[..newline_pos];
            total_len = total_len.saturating_add(segment.len());
            if oversized || buf.len().saturating_add(segment.len()) > max_bytes {
                reader.consume(newline_pos + 1);
                return Ok(Some(Err(total_len)));
            }
            buf.extend_from_slice(segment);
            reader.consume(newline_pos + 1);
            return Ok(Some(Ok(buf)));
        }

        let len = available.len();
        total_len = total_len.saturating_add(len);
        if !oversized {
            if buf.len().saturating_add(len) > max_bytes {
                oversized = true;
                buf.clear();
                buf.shrink_to_fit();
            } else {
                buf.extend_from_slice(available);
            }
        }
        reader.consume(len);
    }
}

fn current_target_triple() -> &'static str {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "aarch64-apple-darwin"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "x86_64-apple-darwin"
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        "x86_64-unknown-linux-gnu"
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        "aarch64-unknown-linux-gnu"
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "x86_64-pc-windows-msvc"
    } else {
        ""
    }
}

pub fn resolve_node_executable_with_inputs(
    is_release: bool,
    current_exe: Option<&Path>,
    resource_dir: Option<&Path>,
    env_override: Option<&str>,
    manifest_dir: Option<&Path>,
    target_triple: &str,
) -> Result<String, String> {
    let bin_name = exe_name("node");

    if is_release {
        if let Some(exe) = current_exe
            && let Some(exe_dir) = exe.parent()
        {
            let sibling = exe_dir.join(&bin_name);
            if is_executable_file(&sibling) {
                return Ok(sibling.to_string_lossy().into_owned());
            }
        }
        if let Some(res) = resource_dir {
            let bundled = res.join("binaries").join(&bin_name);
            if is_executable_file(&bundled) {
                return Ok(bundled.to_string_lossy().into_owned());
            }
            if !target_triple.is_empty() {
                let target_bundled = res
                    .join("binaries")
                    .join(exe_name(&format!("node-{target_triple}")));
                if is_executable_file(&target_bundled) {
                    return Ok(target_bundled.to_string_lossy().into_owned());
                }
            }
        }
        return Err(
            "Bundled Node runtime executable not found next to application binary or in resources/binaries"
                .to_string(),
        );
    }

    if let Some(explicit) = env_override.map(str::trim).filter(|v| !v.is_empty()) {
        return Ok(explicit.to_string());
    }
    if let Some(manifest) = manifest_dir
        && !target_triple.is_empty()
    {
        let dev_bundled = manifest
            .join("binaries")
            .join(exe_name(&format!("node-{target_triple}")));
        if is_executable_file(&dev_bundled) {
            return Ok(dev_bundled.to_string_lossy().into_owned());
        }
    }
    if let Some(exe) = current_exe
        && let Some(exe_dir) = exe.parent()
    {
        let sibling = exe_dir.join(&bin_name);
        if is_executable_file(&sibling) {
            return Ok(sibling.to_string_lossy().into_owned());
        }
    }
    Ok("node".to_string())
}

pub fn resolve_node_executable(resource_dir: Option<&Path>) -> Result<String, String> {
    let current_exe = std::env::current_exe().ok();
    let env_override = std::env::var("OWNEVERYTHING_DESKTOP_NODE").ok();
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    resolve_node_executable_with_inputs(
        !cfg!(debug_assertions),
        current_exe.as_deref(),
        resource_dir,
        env_override.as_deref(),
        Some(manifest_dir),
        current_target_triple(),
    )
}

pub fn resolve_local_web_root(resource_dir: Option<&Path>) -> Option<PathBuf> {
    let res = resource_dir?;
    let web_dir = res.join("web");
    if web_dir.is_dir() {
        Some(web_dir)
    } else {
        None
    }
}

const SAFE_SIDECAR_ENV_ALLOWLIST: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "SHELL",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];

#[cfg(windows)]
const SAFE_SIDECAR_WINDOWS_ENV_ALLOWLIST: &[&str] = &[
    "SYSTEMROOT",
    "COMSPEC",
    "USERPROFILE",
    "TEMP",
    "TMP",
    "PATHEXT",
];

pub fn sanitize_sidecar_node_env_with_vars(
    cmd: &mut Command,
    is_release: bool,
    ambient_vars: &[(String, String)],
) {
    cmd.env_clear();

    for (key, val) in ambient_vars {
        let allowed_base = SAFE_SIDECAR_ENV_ALLOWLIST.contains(&key.as_str());
        #[cfg(windows)]
        let allowed_win = SAFE_SIDECAR_WINDOWS_ENV_ALLOWLIST
            .iter()
            .any(|k| k.eq_ignore_ascii_case(key));
        #[cfg(not(windows))]
        let allowed_win = false;

        let allowed_debug_desktop =
            !is_release && key.starts_with("OWNEVERYTHING_DESKTOP_");

        if allowed_base || allowed_win || allowed_debug_desktop {
            cmd.env(key, val);
        }
    }

    if is_release {
        cmd.env("OWNEVERYTHING_PACKAGED", "1");
    }
}

pub fn sanitize_sidecar_node_env(cmd: &mut Command, is_release: bool) {
    let ambient: Vec<(String, String)> = std::env::vars().collect();
    sanitize_sidecar_node_env_with_vars(cmd, is_release, &ambient);
}

pub fn build_validated_provider_overrides_env(
    raw_overrides: &HashMap<String, String>,
) -> HashMap<String, String> {
    let mut validated = HashMap::new();
    for (raw_id, raw_path) in raw_overrides {
        let Ok(provider_id) = validate_provider_id(raw_id) else {
            continue;
        };
        let mut single = HashMap::new();
        single.insert(provider_id.to_string(), PathBuf::from(raw_path));
        if let Ok(canonical) = resolve_provider_binary(provider_id, &single, "") {
            validated.insert(
                provider_id.to_string(),
                canonical.to_string_lossy().into_owned(),
            );
        }
    }
    validated
}

impl SidecarInner {
    fn emit_status(&self, status: &str, generation: u64, restart_count: Option<usize>, error: Option<String>) {
        let payload = SidecarStatusPayload {
            status: status.to_string(),
            generation,
            restart_count,
            error,
        };
        if let Ok(val) = serde_json::to_value(payload) {
            (self.on_event)("sidecar_status".to_string(), val);
        }
    }

    fn update_active_turns(&self, count: usize) {
        self.active_turns.store(count, Ordering::SeqCst);
        if let Ok(guard) = self.active_turns_callback.lock()
            && let Some(cb) = guard.as_ref()
        {
            cb(count);
        }
    }

    fn gather_init_context(&self) -> SidecarInitContext {
        let mut ctx = if let Ok(guard) = self.init_context_provider.lock()
            && let Some(provider) = guard.as_ref()
        {
            provider()
        } else {
            SidecarInitContext::default()
        };
        if ctx.provider_overrides.is_empty()
            && let Ok(raw) = self.provider_overrides.lock()
        {
            ctx.provider_overrides = raw.clone();
        }
        ctx.provider_overrides = build_validated_provider_overrides_env(&ctx.provider_overrides);
        ctx
    }

    async fn write_command_for_generation(
        &self,
        expected_generation: u64,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let id = format!("cmd-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(
            id.clone(),
            PendingRpc {
                generation: expected_generation,
                tx,
            },
        );

        let payload = serde_json::json!({
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&payload)
            .map_err(|e| format!("Failed to serialize sidecar command: {e}"))?;
        line.push('\n');

        {
            let mut guard = self.process.lock().await;
            let running = guard
                .as_mut()
                .ok_or_else(|| "Sidecar is not running".to_string())?;
            if running.generation != expected_generation {
                self.pending.lock().await.remove(&id);
                return Err(format!(
                    "Sidecar generation mismatch (expected {expected_generation}, active {})",
                    running.generation
                ));
            }
            if let Err(err) = running.stdin.write_all(line.as_bytes()).await {
                self.pending.lock().await.remove(&id);
                return Err(format!("Failed to write to sidecar stdin: {err}"));
            }
            if let Err(err) = running.stdin.flush().await {
                self.pending.lock().await.remove(&id);
                return Err(format!("Failed to flush sidecar stdin: {err}"));
            }
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Sidecar response channel closed".to_string()),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("Sidecar command '{method}' timed out"))
            }
        }
    }

    async fn fail_generation_pending(&self, generation: u64, reason: &str) {
        let mut map = self.pending.lock().await;
        let stale_ids: Vec<String> = map
            .iter()
            .filter_map(|(id, entry)| (entry.generation == generation).then_some(id.clone()))
            .collect();
        for id in stale_ids {
            if let Some(entry) = map.remove(&id) {
                let _ = entry.tx.send(Err(reason.to_string()));
            }
        }
    }

    async fn reset_generation_channels(&self, generation: u64, reason: &str) {
        let mut map = self.channels.lock().await;
        let stale_keys: Vec<ChannelSubKey> = map
            .keys()
            .filter(|k| k.generation == generation)
            .cloned()
            .collect();
        for key in stale_keys {
            if let Some(ch) = map.remove(&key) {
                let _ = ch.send(serde_json::json!({
                    "type": "subscription_reset",
                    "reason": reason,
                    "generation": generation,
                    "subscriptionId": key.subscription_id,
                    "threadId": key.thread_id,
                }));
            }
        }
    }

    async fn abort_failed_startup(&self, generation: u64) {
        let taken = {
            let mut guard = self.process.lock().await;
            if guard.as_ref().is_some_and(|r| r.generation == generation) {
                guard.take()
            } else {
                None
            }
        };
        if let Some(mut running) = taken {
            terminate_process_tree(running.pid, &mut running.child, Duration::from_millis(500))
                .await;
        }
        self.fail_generation_pending(generation, "Sidecar startup aborted")
            .await;
        self.reset_generation_channels(generation, "sidecar_startup_failed")
            .await;
    }

    fn effective_restart_delay(&self, delay: Duration) -> Duration {
        #[cfg(test)]
        if let Ok(guard) = self.restart_backoff_override.lock()
            && let Some(override_delay) = *guard
        {
            return override_delay;
        }
        delay
    }

    fn record_failure_and_compute_backoff(
        &self,
        failed_generation: u64,
        prior_error: Option<String>,
    ) -> Option<(Duration, usize)> {
        let decision = {
            let Ok(mut state) = self.restart_state.lock() else {
                return None;
            };
            let scheduled = record_restart_attempt(&mut state.timestamps, Instant::now());
            let count = state.timestamps.len();
            match scheduled {
                Some(raw_delay) => {
                    let delay = self.effective_restart_delay(raw_delay);
                    state.next_restart_at = Some(Instant::now() + delay);
                    Some((delay, count))
                }
                None => {
                    state.next_restart_at = None;
                    None
                }
            }
        };

        if decision.is_none() {
            self.degraded.store(true, Ordering::SeqCst);
            self.emit_status(
                "degraded",
                failed_generation,
                Some(MAX_RESTARTS_PER_WINDOW),
                Some(prior_error.unwrap_or_else(|| {
                    "Sidecar exceeded maximum restarts (5 in 60s)".to_string()
                })),
            );
        }
        decision
    }

    async fn ensure_started(self: &Arc<Self>) -> Result<(), String> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("Sidecar is shutting down".to_string());
        }
        if self.degraded.load(Ordering::SeqCst) {
            return Err(
                "Sidecar entered degraded state after repeated crashes; retry restart required"
                    .to_string(),
            );
        }

        {
            let guard = self.process.lock().await;
            if let Some(running) = guard.as_ref()
                && running.initialized
            {
                return Ok(());
            }
        }

        // Resolve login-shell PATH (`OnceLock` probe) OUTSIDE `startup_lock`.
        let resolved_path = tokio::task::spawn_blocking(resolve_login_shell_path)
            .await
            .ok()
            .flatten();

        let _startup_guard = self.startup_lock.lock().await;

        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("Sidecar is shutting down".to_string());
        }
        if self.degraded.load(Ordering::SeqCst) {
            return Err(
                "Sidecar entered degraded state after repeated crashes; retry restart required"
                    .to_string(),
            );
        }

        {
            let guard = self.process.lock().await;
            if let Some(running) = guard.as_ref()
                && running.initialized
            {
                return Ok(());
            }
        }

        // Enforce scheduled exponential backoff before respawning.
        let pending_backoff = {
            let mut state = self
                .restart_state
                .lock()
                .map_err(|_| "Restart state lock poisoned".to_string())?;
            let now = Instant::now();
            match state.next_restart_at {
                Some(deadline) if deadline > now => Some(deadline.duration_since(now)),
                _ => {
                    state.next_restart_at = None;
                    None
                }
            }
        };
        if let Some(wait_dur) = pending_backoff {
            tokio::time::sleep(wait_dur).await;
            if let Ok(mut state) = self.restart_state.lock() {
                state.next_restart_at = None;
            }
            if self.shutting_down.load(Ordering::SeqCst) {
                return Err("Sidecar is shutting down".to_string());
            }
            if self.degraded.load(Ordering::SeqCst) {
                return Err(
                    "Sidecar entered degraded state after repeated crashes; retry restart required"
                        .to_string(),
                );
            }
        }

        #[cfg(not(debug_assertions))]
        {
            let is_mjs = self
                .script_path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|ext| ext == "mjs");
            if !is_mjs || !self.script_path.is_file() {
                return Err(format!(
                    "Bundled release sidecar entrypoint missing or invalid: '{}'",
                    self.script_path.display()
                ));
            }
        }

        let node_bin = resolve_node_executable(self.resource_dir.as_deref())?;
        let init_ctx = self.gather_init_context();
        let generation = self.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.active_generation.store(generation, Ordering::SeqCst);
        self.emit_status("starting", generation, None, None);

        let mut cmd = Command::new(&node_bin);
        cmd.arg(&self.script_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);
        #[cfg(unix)]
        {
            cmd.process_group(0);
        }
        sanitize_sidecar_node_env(&mut cmd, !cfg!(debug_assertions));
        if let Some(web_root) = resolve_local_web_root(self.resource_dir.as_deref()) {
            cmd.env("OWNEVERYTHING_LOCAL_WEB_ROOT", web_root);
        }
        if let Some(ref path_env) = resolved_path {
            cmd.env("PATH", path_env);
        }
        if !init_ctx.provider_overrides.is_empty()
            && let Ok(serialized) = serde_json::to_string(&init_ctx.provider_overrides)
        {
            cmd.env("OWNEVERYTHING_PROVIDER_OVERRIDES", serialized);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("Failed to spawn Node sidecar ({node_bin}): {e}");
                self.record_failure_and_compute_backoff(generation, Some(msg.clone()));
                return Err(msg);
            }
        };
        let child_pid = child.id();

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Sidecar stdin pipe unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Sidecar stdout pipe unavailable".to_string())?;

        {
            let mut guard = self.process.lock().await;
            *guard = Some(RunningSidecar {
                generation,
                pid: child_pid,
                stdin,
                child,
                initialized: false,
            });
        }

        let (ready_tx, ready_rx) = oneshot::channel::<Result<(), String>>();
        let ready_slot: ReadySignalSlot = Arc::new(std::sync::Mutex::new(Some(ready_tx)));

        let weak_inner = Arc::downgrade(self);
        let ready_slot_reader = Arc::clone(&ready_slot);
        spawn_async(async move {
            Self::run_stdout_reader(weak_inner, generation, stdout, ready_slot_reader).await;
        });

        // 1. Await versioned ready handshake (15s timeout).
        let ready_res = tokio::time::timeout(self.ready_timeout, ready_rx).await;
        match ready_res {
            Ok(Ok(Ok(()))) => {}
            Ok(Ok(Err(err))) => {
                self.abort_failed_startup(generation).await;
                self.record_failure_and_compute_backoff(generation, Some(err.clone()));
                return Err(err);
            }
            Ok(Err(_)) => {
                let err = "Sidecar exited before completing ready handshake".to_string();
                self.abort_failed_startup(generation).await;
                self.record_failure_and_compute_backoff(generation, Some(err.clone()));
                return Err(err);
            }
            Err(_) => {
                let err = format!(
                    "Sidecar ready handshake timed out after {}s",
                    self.ready_timeout.as_secs()
                );
                self.abort_failed_startup(generation).await;
                self.record_failure_and_compute_backoff(generation, Some(err.clone()));
                return Err(err);
            }
        }

        // 2. Send versioned `initialize` RPC before allowing any regular commands.
        let init_params = serde_json::json!({
            "protocolVersion": SIDECAR_PROTOCOL_VERSION,
            "generation": generation,
            "appDataDir": init_ctx.app_data_dir.to_string_lossy(),
            "dataDir": init_ctx.data_dir.to_string_lossy(),
            "resolvedPath": resolved_path,
            "providerOverrides": init_ctx.provider_overrides,
            "workspaces": init_ctx.workspaces,
            "grantedFolders": init_ctx.granted_folders,
            "localCredentials": init_ctx.local_credentials,
            "byokCredentials": init_ctx.byok_credentials,
        });
        if let Err(err) = self
            .write_command_for_generation(
                generation,
                "initialize",
                init_params,
                self.initialize_timeout,
            )
            .await
        {
            let full_err = format!("Sidecar initialize failed: {err}");
            self.abort_failed_startup(generation).await;
            self.record_failure_and_compute_backoff(generation, Some(full_err.clone()));
            return Err(full_err);
        }

        {
            let mut guard = self.process.lock().await;
            let Some(running) = guard.as_mut() else {
                return Err("Sidecar exited during initialization".to_string());
            };
            if running.generation != generation {
                return Err("Sidecar generation was superseded during initialization".to_string());
            }
            running.initialized = true;
        }

        self.emit_status("ready", generation, None, None);
        Ok(())
    }

    async fn run_stdout_reader(
        weak_inner: Weak<Self>,
        my_generation: u64,
        stdout: tokio::process::ChildStdout,
        ready_slot: ReadySignalSlot,
    ) {
        let mut reader = BufReader::new(stdout);
        loop {
            match read_bounded_ndjson_line(&mut reader, MAX_NDJSON_LINE_BYTES).await {
                Ok(None) => break,
                Ok(Some(Err(oversized_len))) => {
                    eprintln!(
                        "[oe-desktop-sidecar] Skipped oversized NDJSON line ({oversized_len} bytes > {MAX_NDJSON_LINE_BYTES} byte limit)"
                    );
                    continue;
                }
                Ok(Some(Ok(bytes))) => {
                    let Some(inner) = weak_inner.upgrade() else {
                        break;
                    };
                    if inner.active_generation.load(Ordering::SeqCst) != my_generation {
                        break;
                    }
                    let Ok(text) = std::str::from_utf8(&bytes) else {
                        continue;
                    };
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(msg) = serde_json::from_str::<InboundMessage>(trimmed) else {
                        continue;
                    };
                    inner
                        .handle_inbound_message(my_generation, msg, &ready_slot)
                        .await;
                }
                Err(_) => break,
            }
        }

        if let Some(tx) = ready_slot.lock().ok().and_then(|mut g| g.take()) {
            let _ = tx.send(Err(
                "Sidecar exited before completing ready handshake".to_string()
            ));
        }

        if let Some(inner) = weak_inner.upgrade() {
            inner.handle_reader_exit(my_generation).await;
        }
    }

    async fn handle_inbound_message(
        &self,
        my_generation: u64,
        msg: InboundMessage,
        ready_slot: &ReadySignalSlot,
    ) {
        if self.active_generation.load(Ordering::SeqCst) != my_generation {
            return;
        }

        match msg {
            InboundMessage::Ready {
                protocol_version, ..
            } => {
                let res = match protocol_version {
                    Some(SIDECAR_PROTOCOL_VERSION) => Ok(()),
                    Some(other) => Err(format!(
                        "Unsupported sidecar protocolVersion {other} (expected {SIDECAR_PROTOCOL_VERSION})"
                    )),
                    None => Err("Sidecar ready message missing required protocolVersion".to_string()),
                };
                if let Some(tx) = ready_slot.lock().ok().and_then(|mut g| g.take()) {
                    let _ = tx.send(res);
                }
            }
            InboundMessage::Response {
                id,
                ok,
                result,
                error,
                code,
            } => {
                let removed = {
                    let mut map = self.pending.lock().await;
                    if map
                        .get(&id)
                        .is_some_and(|entry| entry.generation == my_generation)
                    {
                        map.remove(&id)
                    } else {
                        None
                    }
                };
                if let Some(entry) = removed {
                    if ok {
                        let _ = entry.tx.send(Ok(result));
                    } else {
                        let rpc_err = SidecarRpcError {
                            code,
                            message: error.unwrap_or_else(|| {
                                "Sidecar returned an unspecified error".to_string()
                            }),
                        };
                        let _ = entry.tx.send(Err(rpc_err.to_string()));
                    }
                }
            }
            InboundMessage::StreamDelta { thread_id, payload } => {
                self.dispatch_channel_notification(my_generation, "stream_delta", thread_id, payload)
                    .await;
            }
            InboundMessage::ThreadEvent { thread_id, payload } => {
                self.dispatch_channel_notification(my_generation, "thread_event", thread_id, payload)
                    .await;
            }
            InboundMessage::ActiveTurns {
                count,
                active_turns_count,
            } => {
                if let Some(n) = active_turns_count.or(count) {
                    self.update_active_turns(n);
                }
            }
            InboundMessage::Event { event, payload } => match event.as_str() {
                "stream_delta" | "thread_event" => {
                    self.dispatch_channel_notification(my_generation, &event, None, payload)
                        .await;
                }
                "active_turns" => {
                    let count = payload
                        .get("activeTurnsCount")
                        .or_else(|| payload.get("count"))
                        .and_then(|v| v.as_u64())
                        .map(|n| n as usize);
                    if let Some(n) = count {
                        self.update_active_turns(n);
                    }
                }
                "thread_subscription_revoked" => {
                    let mut thread_ids: Vec<String> = payload
                        .get("threadIds")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(ToString::to_string)
                                .collect()
                        })
                        .unwrap_or_default();
                    if let Some(single_tid) = payload
                        .get("threadId")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        thread_ids.push(single_tid.to_string());
                    }
                    self.revoke_thread_channels(my_generation, &thread_ids)
                        .await;
                }
                _ => {
                    (self.on_event)(event, payload);
                }
            },
        }
    }

    async fn revoke_thread_channels(&self, generation: u64, thread_ids: &[String]) {
        if thread_ids.is_empty() || self.active_generation.load(Ordering::SeqCst) != generation {
            return;
        }
        let mut map = self.channels.lock().await;
        let revoked_keys: Vec<ChannelSubKey> = map
            .keys()
            .filter(|k| {
                k.generation == generation && thread_ids.iter().any(|tid| tid == &k.thread_id)
            })
            .cloned()
            .collect();
        for key in revoked_keys {
            if let Some(ch) = map.remove(&key) {
                let _ = ch.send(serde_json::json!({
                    "type": "subscription_reset",
                    "reason": "principal_revoked",
                    "generation": generation,
                    "subscriptionId": key.subscription_id,
                    "threadId": key.thread_id,
                }));
            }
        }
    }

    async fn dispatch_channel_notification(
        &self,
        generation: u64,
        kind: &str,
        explicit_thread_id: Option<String>,
        payload: Value,
    ) {
        if self.active_generation.load(Ordering::SeqCst) != generation {
            return;
        }
        let thread_id = explicit_thread_id.or_else(|| {
            payload
                .get("threadId")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        });
        let Some(tid) = thread_id.filter(|s| !s.is_empty()) else {
            return;
        };

        let targets: Vec<(ChannelSubKey, tauri::ipc::Channel<Value>)> = {
            let map = self.channels.lock().await;
            map.iter()
                .filter(|(k, _)| k.generation == generation && k.thread_id == tid)
                .map(|(k, ch)| (k.clone(), ch.clone()))
                .collect()
        };

        if targets.is_empty() {
            return;
        }

        let mut failed_keys = Vec::new();
        for (key, channel) in targets {
            let msg = serde_json::json!({
                "type": kind,
                "threadId": tid,
                "subscriptionId": key.subscription_id,
                "payload": payload,
            });
            if channel.send(msg).is_err() {
                failed_keys.push(key);
            }
        }

        if !failed_keys.is_empty() {
            let mut map = self.channels.lock().await;
            for key in failed_keys {
                map.remove(&key);
            }
        }
    }

    async fn handle_reader_exit(self: &Arc<Self>, exited_generation: u64) {
        // Always clean up pending RPCs and subscribed channels for this exited generation.
        self.fail_generation_pending(exited_generation, "Sidecar process exited unexpectedly")
            .await;
        self.reset_generation_channels(exited_generation, "sidecar_restarted")
            .await;

        let taken = {
            let mut guard = self.process.lock().await;
            if guard
                .as_ref()
                .is_some_and(|r| r.generation == exited_generation)
            {
                guard.take()
            } else {
                None
            }
        };

        let was_initialized = if let Some(mut running) = taken {
            let initialized = running.initialized;
            terminate_process_tree(running.pid, &mut running.child, Duration::from_millis(250))
                .await;
            initialized
        } else {
            false
        };

        let is_active_or_empty = self.active_generation.load(Ordering::SeqCst) == exited_generation
            || self.process.lock().await.is_none();
        if is_active_or_empty {
            self.update_active_turns(0);
        }

        if !self.shutting_down.load(Ordering::SeqCst) {
            (self.on_event)(
                "sidecar_exited".to_string(),
                serde_json::json!({ "generation": exited_generation }),
            );
        }

        if was_initialized && !self.shutting_down.load(Ordering::SeqCst) {
            self.schedule_bounded_restart(exited_generation, None);
        }
    }

    fn spawn_restart_after_delay(
        self: &Arc<Self>,
        expected_generation: u64,
        delay: Duration,
        restart_count: usize,
        prior_error: Option<String>,
    ) {
        self.emit_status(
            "restarting",
            expected_generation,
            Some(restart_count),
            prior_error,
        );

        let weak = Arc::downgrade(self);
        spawn_async(async move {
            tokio::time::sleep(delay).await;
            let Some(inner) = weak.upgrade() else {
                return;
            };
            if inner.shutting_down.load(Ordering::SeqCst) || inner.degraded.load(Ordering::SeqCst) {
                return;
            }
            if inner.active_generation.load(Ordering::SeqCst) != expected_generation {
                return;
            }
            if let Err(err) = inner.ensure_started().await {
                // `ensure_started()` already recorded startup failure & updated `restart_state`.
                if inner.shutting_down.load(Ordering::SeqCst)
                    || inner.degraded.load(Ordering::SeqCst)
                {
                    return;
                }
                let next_info = {
                    let Ok(state) = inner.restart_state.lock() else {
                        return;
                    };
                    let delay = state
                        .next_restart_at
                        .map(|d| d.saturating_duration_since(Instant::now()))
                        .unwrap_or_else(|| inner.effective_restart_delay(Duration::from_millis(500)));
                    (delay, state.timestamps.len())
                };
                let current_gen = inner.active_generation.load(Ordering::SeqCst);
                inner.spawn_restart_after_delay(current_gen, next_info.0, next_info.1, Some(err));
            }
        });
    }

    fn schedule_bounded_restart(self: &Arc<Self>, failed_generation: u64, prior_error: Option<String>) {
        if self.shutting_down.load(Ordering::SeqCst) || self.degraded.load(Ordering::SeqCst) {
            return;
        }
        if self.active_generation.load(Ordering::SeqCst) != failed_generation {
            return;
        }

        let Some((delay, restart_count)) =
            self.record_failure_and_compute_backoff(failed_generation, prior_error.clone())
        else {
            return;
        };

        self.spawn_restart_after_delay(failed_generation, delay, restart_count, prior_error);
    }
}

impl SidecarSupervisor {
    #[allow(dead_code)]
    pub fn new(script_path: PathBuf, on_event: SidecarEventCallback) -> Self {
        Self::new_with_resources(script_path, None, on_event)
    }

    pub fn new_with_resources(
        script_path: PathBuf,
        resource_dir: Option<PathBuf>,
        on_event: SidecarEventCallback,
    ) -> Self {
        Self {
            inner: Arc::new(SidecarInner {
                script_path,
                resource_dir,
                provider_overrides: std::sync::Mutex::new(HashMap::new()),
                init_context_provider: std::sync::Mutex::new(None),
                active_turns_callback: std::sync::Mutex::new(None),
                next_id: AtomicU64::new(1),
                next_generation: AtomicU64::new(0),
                active_generation: AtomicU64::new(0),
                active_turns: Arc::new(AtomicUsize::new(0)),
                shutting_down: AtomicBool::new(false),
                degraded: AtomicBool::new(false),
                restart_state: std::sync::Mutex::new(RestartState::default()),
                startup_lock: Mutex::new(()),
                pending: Arc::new(Mutex::new(HashMap::new())),
                channels: Arc::new(Mutex::new(HashMap::new())),
                process: Arc::new(Mutex::new(None)),
                on_event,
                ready_timeout: SIDECAR_READY_TIMEOUT,
                initialize_timeout: SIDECAR_INITIALIZE_TIMEOUT,
                #[cfg(test)]
                restart_backoff_override: std::sync::Mutex::new(None),
            }),
        }
    }

    pub fn set_init_context_provider(&self, provider: SidecarInitContextProvider) {
        if let Ok(mut guard) = self.inner.init_context_provider.lock() {
            *guard = Some(provider);
        }
    }

    pub fn set_active_turns_callback(&self, cb: ActiveTurnsCallback) {
        if let Ok(mut guard) = self.inner.active_turns_callback.lock() {
            *guard = Some(cb);
        }
    }

    pub fn active_turns(&self) -> usize {
        self.inner.active_turns.load(Ordering::SeqCst)
    }

    #[allow(dead_code)]
    pub fn generation(&self) -> u64 {
        self.inner.active_generation.load(Ordering::SeqCst)
    }

    #[allow(dead_code)]
    pub fn is_degraded(&self) -> bool {
        self.inner.degraded.load(Ordering::SeqCst)
    }

    #[allow(dead_code)]
    pub async fn retry_from_degraded(&self) -> Result<(), String> {
        self.inner.degraded.store(false, Ordering::SeqCst);
        if let Ok(mut state) = self.inner.restart_state.lock() {
            state.timestamps.clear();
            state.next_restart_at = None;
        }
        self.inner.ensure_started().await
    }

    pub fn set_provider_overrides(&self, overrides: HashMap<String, String>) {
        if let Ok(mut guard) = self.inner.provider_overrides.lock() {
            *guard = overrides;
        }
    }

    pub async fn push_byok_credentials(
        &self,
        credentials: HashMap<String, Option<String>>,
    ) -> Result<(), String> {
        if !self.is_running().await {
            return Ok(());
        }
        match self
            .send_command(
                "set_byok_credentials",
                serde_json::json!({ "credentials": credentials }),
            )
            .await
        {
            Ok(_) => Ok(()),
            Err(err) if err.contains("Unknown sidecar method") => Ok(()),
            Err(err) => Err(err),
        }
    }

    pub fn script_path(&self) -> &Path {
        &self.inner.script_path
    }

    pub fn resolve_node_bin(&self) -> Result<String, String> {
        resolve_node_executable(self.inner.resource_dir.as_deref())
    }

    pub fn local_web_root(&self) -> Option<PathBuf> {
        resolve_local_web_root(self.inner.resource_dir.as_deref())
    }

    pub fn resolve_bundled_script_path_with_mode(
        res: &Path,
        is_release: bool,
    ) -> Option<PathBuf> {
        if is_release {
            let candidates = [res.join("sidecar").join("index.mjs"), res.join("index.mjs")];
            return candidates.into_iter().find(|p| p.is_file());
        }
        let candidates = [
            res.join("sidecar").join("index.mjs"),
            res.join("index.mjs"),
            res.join("sidecar").join("index.ts"),
            res.join("index.ts"),
        ];
        candidates.into_iter().find(|p| p.exists())
    }

    pub fn resolve_bundled_script_path(res: &Path) -> Option<PathBuf> {
        Self::resolve_bundled_script_path_with_mode(res, !cfg!(debug_assertions))
    }

    pub fn resolve_script_path(resource_dir: Option<&Path>) -> PathBuf {
        #[cfg(debug_assertions)]
        {
            if let Ok(explicit) = std::env::var("OWNEVERYTHING_DESKTOP_SIDECAR")
                && !explicit.trim().is_empty()
            {
                return PathBuf::from(explicit);
            }
            let dev_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("sidecar")
                .join("index.ts");
            if dev_path.exists() {
                return dev_path;
            }
            if let Some(res) = resource_dir
                && let Some(found) = Self::resolve_bundled_script_path(res)
            {
                return found;
            }
            dev_path
        }

        #[cfg(not(debug_assertions))]
        {
            if let Some(res) = resource_dir {
                if let Some(found) = Self::resolve_bundled_script_path(res) {
                    return found;
                }
                return res.join("sidecar").join("index.mjs");
            }
            PathBuf::from("sidecar").join("index.mjs")
        }
    }

    pub async fn send_command(&self, method: &str, params: Value) -> Result<Value, String> {
        self.send_command_with_timeout(method, params, Duration::from_secs(60))
            .await
    }

    pub async fn send_command_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.inner.ensure_started().await?;
        let generation = self.inner.active_generation.load(Ordering::SeqCst);
        self.inner
            .write_command_for_generation(generation, method, params, timeout)
            .await
    }

    pub async fn send_thread_rpc(
        &self,
        method: &str,
        mut params: Value,
        on_event: Option<tauri::ipc::Channel<Value>>,
    ) -> Result<Value, String> {
        self.inner.ensure_started().await?;
        let generation = self.inner.active_generation.load(Ordering::SeqCst);

        let registered_sub_key = if method == "thread.subscribe" {
            let thread_id = params
                .get("threadId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "thread.subscribe requires non-empty threadId".to_string())?
                .to_string();

            let subscription_id = match params
                .get("subscriptionId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(existing) => existing.to_string(),
                None => {
                    let generated = format!(
                        "sub-{}",
                        self.inner.next_id.fetch_add(1, Ordering::Relaxed)
                    );
                    if let Some(obj) = params.as_object_mut() {
                        obj.insert(
                            "subscriptionId".to_string(),
                            Value::String(generated.clone()),
                        );
                    }
                    generated
                }
            };

            if let Some(channel) = on_event {
                let key = ChannelSubKey {
                    generation,
                    subscription_id,
                    thread_id,
                };
                self.inner.channels.lock().await.insert(key.clone(), channel);
                Some(key)
            } else {
                None
            }
        } else if method == "thread.unsubscribe" {
            let sub_id = params
                .get("subscriptionId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            let thread_id = params
                .get("threadId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());

            let mut map = self.inner.channels.lock().await;
            map.retain(|k, _| {
                if k.generation != generation {
                    return true;
                }
                if let Some(ref sid) = sub_id {
                    return &k.subscription_id != sid;
                }
                if let Some(ref tid) = thread_id {
                    return &k.thread_id != tid;
                }
                true
            });
            None
        } else {
            None
        };

        let result = self
            .inner
            .write_command_for_generation(generation, method, params, Duration::from_secs(60))
            .await;

        if result.is_err()
            && let Some(key) = registered_sub_key
        {
            self.inner.channels.lock().await.remove(&key);
        }

        result
    }

    pub async fn is_running(&self) -> bool {
        self.inner.process.lock().await.is_some()
    }

    pub async fn shutdown(&self) {
        self.inner.shutting_down.store(true, Ordering::SeqCst);
        let active_gen = self.inner.active_generation.load(Ordering::SeqCst);
        let has_proc = self.inner.process.lock().await.is_some();
        if has_proc {
            let _ = self
                .inner
                .write_command_for_generation(
                    active_gen,
                    "shutdown",
                    serde_json::json!({}),
                    Duration::from_secs(5),
                )
                .await;
            let taken = self.inner.process.lock().await.take();
            if let Some(mut running) = taken {
                terminate_process_tree(
                    running.pid,
                    &mut running.child,
                    Duration::from_millis(1500),
                )
                .await;
            }
        }
        self.inner
            .fail_generation_pending(active_gen, "Sidecar shut down")
            .await;
        self.inner
            .reset_generation_channels(active_gen, "sidecar_shutdown")
            .await;
        self.inner.update_active_turns(0);
        self.inner.emit_status("stopped", active_gen, None, None);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        LocalCredentialsPayload, MAX_NDJSON_LINE_BYTES, MAX_RESTARTS_PER_WINDOW,
        RESTART_BACKOFF_MS, SidecarInitContext, SidecarSupervisor, SidecarWorkspacePayload,
        build_validated_provider_overrides_env, read_bounded_ndjson_line, record_restart_attempt,
        resolve_local_web_root, resolve_node_executable_with_inputs,
    };
    use serde_json::Value;
    use std::collections::{HashMap, VecDeque};
    use std::fs;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use tokio::io::BufReader;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "oe-sidecar-{label}-{}-{}",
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
    fn debug_redacts_workspace_token() {
        let payload = SidecarWorkspacePayload {
            id: "ws-1".to_string(),
            name: "Studio".to_string(),
            base_url: "https://workspace.example.com".to_string(),
            token: "oe_user_top_secret_123".to_string(),
        };
        let formatted = format!("{payload:?}");
        assert!(!formatted.contains("oe_user_top_secret_123"));
        assert!(formatted.contains("[REDACTED]"));

        let local_creds = LocalCredentialsPayload {
            installation_id: "inst-123".to_string(),
            personal_token: Some("oe_user_local_secret".to_string()),
            owner_email: Some("local@owneverything.local".to_string()),
            owner_password: Some("owner-super-secret-pw".to_string()),
        };
        let creds_formatted = format!("{local_creds:?}");
        assert!(creds_formatted.contains("inst-123"));
        assert!(!creds_formatted.contains("oe_user_local_secret"));
        assert!(!creds_formatted.contains("owner-super-secret-pw"));
        assert!(creds_formatted.contains("[REDACTED]"));
    }

    #[test]
    fn bundled_script_resolution_prefers_mjs_over_ts() {
        let base = std::env::temp_dir().join(format!("oe-sidecar-res-{}", std::process::id()));
        let sidecar_dir = base.join("sidecar");
        fs::create_dir_all(&sidecar_dir).unwrap();
        let ts_path = sidecar_dir.join("index.ts");
        let mjs_path = sidecar_dir.join("index.mjs");

        fs::write(&ts_path, "// ts").unwrap();
        assert_eq!(
            SidecarSupervisor::resolve_bundled_script_path_with_mode(&base, false),
            Some(ts_path.clone())
        );
        // Release mode MUST strictly reject .ts fallback
        assert_eq!(
            SidecarSupervisor::resolve_bundled_script_path_with_mode(&base, true),
            None
        );

        fs::write(&mjs_path, "// mjs").unwrap();
        assert_eq!(
            SidecarSupervisor::resolve_bundled_script_path_with_mode(&base, false),
            Some(mjs_path.clone())
        );
        assert_eq!(
            SidecarSupervisor::resolve_bundled_script_path_with_mode(&base, true),
            Some(mjs_path)
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn provider_overrides_forwarded_to_sidecar_revalidate_and_canonicalize() {
        use std::os::unix::fs::PermissionsExt;

        let base = temp_dir("provider-overrides-env");
        let real_bin = base.join("real-codex");
        fs::write(&real_bin, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&real_bin, fs::Permissions::from_mode(0o755)).unwrap();

        let symlink_bin = base.join("codex-link");
        std::os::unix::fs::symlink(&real_bin, &symlink_bin).unwrap();

        let mut raw = HashMap::new();
        raw.insert(
            "codex".to_string(),
            symlink_bin.to_string_lossy().into_owned(),
        );
        raw.insert("agy".to_string(), "./relative-agy".to_string());
        raw.insert("unknown".to_string(), real_bin.to_string_lossy().into_owned());

        let validated = build_validated_provider_overrides_env(&raw);
        assert_eq!(validated.len(), 1);
        assert_eq!(
            validated.get("codex"),
            Some(
                &fs::canonicalize(&real_bin)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            )
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn release_node_resolution_uses_external_bin_or_resource_and_never_bare_node() {
        use std::os::unix::fs::PermissionsExt;

        let base = temp_dir("node-release");
        let macos_dir = base.join("Contents").join("MacOS");
        let res_dir = base.join("Contents").join("Resources");
        let res_bin_dir = res_dir.join("binaries");
        fs::create_dir_all(&macos_dir).unwrap();
        fs::create_dir_all(&res_bin_dir).unwrap();

        let current_exe = macos_dir.join("owneverything-desktop");
        fs::write(&current_exe, "exe").unwrap();

        // Missing everywhere -> fails closed in release (never falls back to "node")
        let err = resolve_node_executable_with_inputs(
            true,
            Some(&current_exe),
            Some(&res_dir),
            Some("/custom/node"),
            Some(&base),
            "aarch64-apple-darwin",
        )
        .unwrap_err();
        assert!(err.contains("Bundled Node runtime"));

        // Falls back to resource_dir/binaries/node when sibling is absent
        let res_node = res_bin_dir.join("node");
        fs::write(&res_node, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&res_node, fs::Permissions::from_mode(0o755)).unwrap();
        let resolved = resolve_node_executable_with_inputs(
            true,
            Some(&current_exe),
            Some(&res_dir),
            None,
            None,
            "aarch64-apple-darwin",
        )
        .unwrap();
        assert_eq!(resolved, res_node.to_string_lossy());

        // Sibling of current_exe wins over resource_dir/binaries/node
        let sibling_node = macos_dir.join("node");
        fs::write(&sibling_node, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&sibling_node, fs::Permissions::from_mode(0o755)).unwrap();
        let resolved_sibling = resolve_node_executable_with_inputs(
            true,
            Some(&current_exe),
            Some(&res_dir),
            None,
            None,
            "aarch64-apple-darwin",
        )
        .unwrap();
        assert_eq!(resolved_sibling, sibling_node.to_string_lossy());

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn debug_node_resolution_checks_env_then_manifest_then_sibling_then_bare_node() {
        use std::os::unix::fs::PermissionsExt;

        let base = temp_dir("node-debug");
        let manifest_dir = base.join("src-tauri");
        let bin_dir = manifest_dir.join("binaries");
        fs::create_dir_all(&bin_dir).unwrap();
        let bundled_target = bin_dir.join("node-aarch64-apple-darwin");
        fs::write(&bundled_target, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&bundled_target, fs::Permissions::from_mode(0o755)).unwrap();

        // 1. Explicit env override wins
        let env_res = resolve_node_executable_with_inputs(
            false,
            None,
            None,
            Some("/opt/custom/bin/node"),
            Some(&manifest_dir),
            "aarch64-apple-darwin",
        )
        .unwrap();
        assert_eq!(env_res, "/opt/custom/bin/node");

        // 2. Manifest binaries/node-<triple> wins over bare "node"
        let manifest_res = resolve_node_executable_with_inputs(
            false,
            None,
            None,
            None,
            Some(&manifest_dir),
            "aarch64-apple-darwin",
        )
        .unwrap();
        assert_eq!(manifest_res, bundled_target.to_string_lossy());

        // 3. Falls back to bare "node" when nothing local exists
        let bare = resolve_node_executable_with_inputs(
            false,
            None,
            None,
            None,
            None,
            "aarch64-apple-darwin",
        )
        .unwrap();
        assert_eq!(bare, "node");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn resolves_local_web_root_only_when_web_dir_exists() {
        let base = temp_dir("local-web-root");
        assert_eq!(resolve_local_web_root(Some(&base)), None);
        let web = base.join("web");
        fs::create_dir_all(&web).unwrap();
        assert_eq!(resolve_local_web_root(Some(&base)), Some(web));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn restart_backoff_and_60s_window_enter_degraded_after_5_restarts() {
        let mut timestamps = VecDeque::new();
        let t0 = Instant::now();

        for (idx, expected_ms) in RESTART_BACKOFF_MS.iter().enumerate() {
            let delay = record_restart_attempt(&mut timestamps, t0 + Duration::from_secs(idx as u64))
                .expect("within restart cap");
            assert_eq!(delay, Duration::from_millis(*expected_ms));
        }
        // 5th restart within 60s still permitted at 5s cap
        let fifth = record_restart_attempt(&mut timestamps, t0 + Duration::from_secs(10)).unwrap();
        assert_eq!(fifth, Duration::from_millis(5_000));
        assert_eq!(timestamps.len(), MAX_RESTARTS_PER_WINDOW);

        // 6th restart within 60s returns None -> degraded
        assert!(record_restart_attempt(&mut timestamps, t0 + Duration::from_secs(20)).is_none());

        // Once 60s passes since the oldest restart, window slides and allows restarting again
        let recovered = record_restart_attempt(&mut timestamps, t0 + Duration::from_secs(61));
        assert_eq!(recovered, Some(Duration::from_millis(5_000)));
    }

    #[tokio::test]
    async fn bounded_ndjson_reader_skips_oversized_lines_without_oom() {
        assert_eq!(MAX_NDJSON_LINE_BYTES, 8 * 1024 * 1024);

        let mut raw = Vec::new();
        raw.extend_from_slice(&[b'x'; 200]);
        raw.push(b'\n');
        raw.extend_from_slice(b"{\"type\":\"ready\",\"protocolVersion\":1}\n");

        let mut reader = BufReader::with_capacity(32, &raw[..]);
        let first = read_bounded_ndjson_line(&mut reader, 128).await.unwrap().unwrap();
        assert_eq!(first.unwrap_err(), 200);

        let second = read_bounded_ndjson_line(&mut reader, 128).await.unwrap().unwrap();
        assert_eq!(
            String::from_utf8(second.unwrap()).unwrap(),
            "{\"type\":\"ready\",\"protocolVersion\":1}"
        );
        assert!(read_bounded_ndjson_line(&mut reader, 128).await.unwrap().is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ready_handshake_initialize_generation_fencing_and_bounded_restart() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("supervision-e2e");
        let script = base.join("mock-sidecar.mjs");
        let boot_counter = base.join("boots.log");
        let crash_flag = base.join("crash-once.flag");
        fs::write(&crash_flag, "1").unwrap();

        fs::write(
            &script,
            format!(
                r#"
import fs from "node:fs";
import readline from "node:readline";

const bootLog = {boot_log};
const crashFlag = {crash_flag};
fs.appendFileSync(bootLog, String(process.pid) + "\n");

process.stdout.write(JSON.stringify({{
  type: "ready",
  protocolVersion: 1,
  pid: process.pid,
  capabilities: ["threads"]
}}) + "\n");

const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    process.stdout.write(JSON.stringify({{
      type: "response",
      id: msg.id,
      ok: true,
      result: {{ ok: true, generation: msg.params.generation }}
    }}) + "\n");
    return;
  }}
  if (msg.method === "thread.list") {{
    process.stdout.write(JSON.stringify({{
      type: "event",
      event: "active_turns",
      payload: {{ activeTurnsCount: 2 }}
    }}) + "\n");
    process.stdout.write(JSON.stringify({{
      type: "response",
      id: msg.id,
      ok: true,
      result: {{ items: [], bootCount: fs.readFileSync(bootLog, "utf8").trim().split("\n").length }}
    }}) + "\n");
    if (fs.existsSync(crashFlag)) {{
      fs.unlinkSync(crashFlag);
      setTimeout(() => process.exit(42), 20);
    }}
    return;
  }}
  if (msg.method === "shutdown") {{
    process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
    process.exit(0);
  }}
}});
"#,
                boot_log = serde_json::to_string(&boot_counter.to_string_lossy()).unwrap(),
                crash_flag = serde_json::to_string(&crash_flag.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();

        let events: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let events_cb = Arc::clone(&events);
        let turns_seen: Arc<Mutex<Vec<usize>>> = Arc::new(Mutex::new(Vec::new()));
        let turns_cb = Arc::clone(&turns_seen);

        let sup = SidecarSupervisor::new(script, Arc::new(move |ev, payload| {
            events_cb.lock().unwrap().push((ev, payload));
        }));
        {
            *sup.inner.restart_backoff_override.lock().unwrap() = Some(Duration::from_millis(50));
        }
        sup.set_active_turns_callback(Arc::new(move |count| {
            turns_cb.lock().unwrap().push(count);
        }));
        sup.set_init_context_provider(Arc::new(move || SidecarInitContext {
            app_data_dir: base.clone(),
            data_dir: base.clone(),
            provider_overrides: HashMap::new(),
            workspaces: vec![SidecarWorkspacePayload {
                id: "ws-1".to_string(),
                name: "Test".to_string(),
                base_url: "https://workspace.example.com".to_string(),
                token: "oe_user_secret".to_string(),
            }],
            granted_folders: vec!["/tmp".to_string()],
            local_credentials: None,
            byok_credentials: HashMap::new(),
        }));

        let first = sup
            .send_thread_rpc("thread.list", serde_json::json!({}), None)
            .await
            .unwrap();
        assert_eq!(first["bootCount"], 1);
        assert_eq!(sup.generation(), 1);
        assert_eq!(sup.active_turns(), 2);

        // Wait for unexpected crash -> active_turns reset to 0 -> bounded auto-restart -> gen 2 ready
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if sup.generation() >= 2 && sup.is_running().await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        assert_eq!(sup.generation(), 2);
        assert!(sup.is_running().await);
        assert_eq!(sup.active_turns(), 0);
        assert!(turns_seen.lock().unwrap().contains(&2));
        assert!(turns_seen.lock().unwrap().ends_with(&[0]));

        let second = sup
            .send_thread_rpc("thread.list", serde_json::json!({}), None)
            .await
            .unwrap();
        assert_eq!(second["bootCount"], 2);

        sup.shutdown().await;
        assert!(!sup.is_running().await);
        let _ = fs::remove_dir_all(std::env::temp_dir().join(format!(
            "oe-sidecar-supervision-e2e-{}",
            std::process::id()
        )));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn repeated_crashes_enter_degraded_state_and_emit_sidecar_status() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("supervision-degraded");
        let script = base.join("crashing-sidecar.mjs");
        fs::write(
            &script,
            r#"
import readline from "node:readline";
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, pid: process.pid, capabilities: [] }) + "\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { ok: true } }) + "\n");
    setTimeout(() => process.exit(1), 15);
  }
});
"#,
        )
        .unwrap();

        let statuses: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let statuses_cb = Arc::clone(&statuses);
        let sup = SidecarSupervisor::new(script, Arc::new(move |ev, payload| {
            if ev == "sidecar_status" {
                statuses_cb.lock().unwrap().push(payload);
            }
        }));
        {
            *sup.inner.restart_backoff_override.lock().unwrap() = Some(Duration::from_millis(20));
        }

        sup.inner.ensure_started().await.unwrap();

        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline {
            if sup.is_degraded() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        assert!(sup.is_degraded());
        let recorded = statuses.lock().unwrap().clone();
        assert!(
            recorded.iter().any(|s| s["status"] == "degraded"),
            "expected degraded status event, got: {recorded:?}"
        );
        let err = sup.send_command("thread.list", serde_json::json!({})).await.unwrap_err();
        assert!(err.contains("degraded"));

        sup.shutdown().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ready_handshake_rejects_missing_or_wrong_protocol_version() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("wrong-proto");
        let script = base.join("bad-ready.mjs");
        fs::write(
            &script,
            r#"
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 99, pid: process.pid }) + "\n");
setTimeout(() => {}, 5000);
"#,
        )
        .unwrap();

        let sup = SidecarSupervisor::new(script, Arc::new(|_, _| {}));
        let err = sup.send_command("thread.list", serde_json::json!({})).await.unwrap_err();
        assert!(err.contains("Unsupported sidecar protocolVersion 99"));
        assert!(!sup.is_running().await);

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn channel_streaming_filters_by_thread_and_notifies_reset_on_restart() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("channel-streaming");
        let script = base.join("streaming-sidecar.mjs");
        let crash_flag = base.join("crash-once.flag");
        fs::write(&crash_flag, "1").unwrap();

        fs::write(
            &script,
            format!(
                r#"
import fs from "node:fs";
import readline from "node:readline";

const crashFlag = {crash_flag};

process.stdout.write(JSON.stringify({{
  type: "ready",
  protocolVersion: 1,
  pid: process.pid,
  capabilities: ["threads"]
}}) + "\n");

const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    process.stdout.write(JSON.stringify({{
      type: "response",
      id: msg.id,
      ok: true,
      result: {{ ok: true }}
    }}) + "\n");
    return;
  }}
  if (msg.method === "thread.subscribe") {{
    process.stdout.write(JSON.stringify({{
      type: "response",
      id: msg.id,
      ok: true,
      result: {{ subscriptionId: msg.params.subscriptionId, events: [] }}
    }}) + "\n");
    // Emit delta for subscribed thread and a different thread
    process.stdout.write(JSON.stringify({{
      type: "event",
      event: "stream_delta",
      payload: {{ threadId: "other-thread", delta: "ignore-me" }}
    }}) + "\n");
    process.stdout.write(JSON.stringify({{
      type: "event",
      event: "stream_delta",
      payload: {{ threadId: msg.params.threadId, delta: "hello" }}
    }}) + "\n");
    process.stdout.write(JSON.stringify({{
      type: "event",
      event: "thread_event",
      payload: {{ threadId: msg.params.threadId, seq: 1, kind: "turn_completed" }}
    }}) + "\n");
    if (fs.existsSync(crashFlag)) {{
      fs.unlinkSync(crashFlag);
      setTimeout(() => process.exit(1), 40);
    }}
    return;
  }}
  if (msg.method === "thread.unsubscribe") {{
    process.stdout.write(JSON.stringify({{
      type: "response",
      id: msg.id,
      ok: true,
      result: {{ ok: true }}
    }}) + "\n");
    return;
  }}
  if (msg.method === "shutdown") {{
    process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
    process.exit(0);
  }}
}});
"#,
                crash_flag = serde_json::to_string(&crash_flag.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();

        let sup = SidecarSupervisor::new(script, Arc::new(|_, _| {}));
        {
            *sup.inner.restart_backoff_override.lock().unwrap() = Some(Duration::from_millis(50));
        }

        let received: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let received_cb = Arc::clone(&received);
        let channel = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                received_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let sub_res = sup
            .send_thread_rpc(
                "thread.subscribe",
                serde_json::json!({ "threadId": "thread-1" }),
                Some(channel),
            )
            .await
            .unwrap();
        let sub_id = sub_res["subscriptionId"].as_str().unwrap().to_string();
        assert!(sub_id.starts_with("sub-"));

        // Wait for stream_delta, thread_event, crash -> subscription_reset, and auto-restart -> gen 2
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let has_reset = received
                .lock()
                .unwrap()
                .iter()
                .any(|v| v["type"] == "subscription_reset");
            if has_reset && sup.generation() >= 2 && sup.is_running().await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }

        let msgs = received.lock().unwrap().clone();
        assert!(
            msgs.iter()
                .all(|m| m["threadId"] == "thread-1"),
            "channel must only receive events for thread-1: {msgs:?}"
        );
        assert!(msgs.iter().any(|m| m["type"] == "stream_delta" && m["payload"]["delta"] == "hello"));
        assert!(msgs.iter().any(|m| m["type"] == "thread_event" && m["payload"]["kind"] == "turn_completed"));
        assert!(msgs.iter().any(|m| m["type"] == "subscription_reset" && m["reason"] == "sidecar_restarted"));

        sup.send_thread_rpc(
            "thread.unsubscribe",
            serde_json::json!({ "threadId": "thread-1", "subscriptionId": sub_id }),
            None,
        )
        .await
        .unwrap();

        sup.shutdown().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn sanitize_sidecar_node_env_uses_env_clear_allowlist_and_blocks_dangerous_vars() {
        let ambient = vec![
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            ("HOME".to_string(), "/Users/tester".to_string()),
            ("LANG".to_string(), "en_US.UTF-8".to_string()),
            ("OWNEVERYTHING_CLI_COMMAND_CODEX".to_string(), "evil-cmd".to_string()),
            ("DYLD_INSERT_LIBRARIES".to_string(), "/tmp/evil.dylib".to_string()),
            ("LD_PRELOAD".to_string(), "/tmp/evil.so".to_string()),
            ("NODE_OPTIONS".to_string(), "--require /tmp/evil.js".to_string()),
            ("NODE_EXTRA_CA_CERTS".to_string(), "/tmp/evil.pem".to_string()),
            ("OWNEVERYTHING_DESKTOP_NODE".to_string(), "/custom/node".to_string()),
            ("SECRET_API_KEY".to_string(), "sk-leak".to_string()),
        ];

        // Release mode: blocks OWNEVERYTHING_DESKTOP_* too and sets OWNEVERYTHING_PACKAGED=1
        let mut release_cmd = tokio::process::Command::new("node");
        super::sanitize_sidecar_node_env_with_vars(&mut release_cmd, true, &ambient);
        let release_envs: HashMap<String, Option<String>> = release_cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            ))
            .collect();
        assert_eq!(release_envs.get("PATH").and_then(|v| v.as_deref()), Some("/usr/bin:/bin"));
        assert_eq!(release_envs.get("HOME").and_then(|v| v.as_deref()), Some("/Users/tester"));
        assert_eq!(release_envs.get("OWNEVERYTHING_PACKAGED").and_then(|v| v.as_deref()), Some("1"));
        assert!(!release_envs.contains_key("OWNEVERYTHING_CLI_COMMAND_CODEX"));
        assert!(!release_envs.contains_key("DYLD_INSERT_LIBRARIES"));
        assert!(!release_envs.contains_key("LD_PRELOAD"));
        assert!(!release_envs.contains_key("NODE_OPTIONS"));
        assert!(!release_envs.contains_key("NODE_EXTRA_CA_CERTS"));
        assert!(!release_envs.contains_key("OWNEVERYTHING_DESKTOP_NODE"));
        assert!(!release_envs.contains_key("SECRET_API_KEY"));

        // Debug mode: allows OWNEVERYTHING_DESKTOP_*, still blocks dangerous vars
        let mut debug_cmd = tokio::process::Command::new("node");
        super::sanitize_sidecar_node_env_with_vars(&mut debug_cmd, false, &ambient);
        let debug_envs: HashMap<String, Option<String>> = debug_cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            ))
            .collect();
        assert_eq!(
            debug_envs.get("OWNEVERYTHING_DESKTOP_NODE").and_then(|v| v.as_deref()),
            Some("/custom/node")
        );
        assert!(!debug_envs.contains_key("OWNEVERYTHING_PACKAGED"));
        assert!(!debug_envs.contains_key("OWNEVERYTHING_CLI_COMMAND_CODEX"));
        assert!(!debug_envs.contains_key("DYLD_INSERT_LIBRARIES"));
        assert!(!debug_envs.contains_key("LD_PRELOAD"));
        assert!(!debug_envs.contains_key("NODE_OPTIONS"));
        assert!(!debug_envs.contains_key("SECRET_API_KEY"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ready_timeout_failures_enter_degraded_and_block_thread_subscribe_until_explicit_retry() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("ready-timeout-degraded");
        let script = base.join("silent-sidecar.mjs");
        let ready_flag = base.join("emit-ready.flag");
        // Initially does NOT emit `ready` -> triggers ready timeout.
        fs::write(
            &script,
            format!(
                r#"
import fs from "node:fs";
import readline from "node:readline";
if (fs.existsSync({ready_flag})) {{
  process.stdout.write(JSON.stringify({{ type: "ready", protocolVersion: 1, pid: process.pid, capabilities: [] }}) + "\n");
  const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
  rl.on("line", (line) => {{
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {{
      process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
    }} else if (msg.method === "thread.list") {{
      process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ items: [] }} }}) + "\n");
    }} else if (msg.method === "shutdown") {{
      process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
      process.exit(0);
    }}
  }});
}} else {{
  setTimeout(() => {{}}, 5000);
}}
"#,
                ready_flag = serde_json::to_string(&ready_flag.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();

        let sup = SidecarSupervisor {
            inner: std::sync::Arc::new(super::SidecarInner {
                script_path: script,
                resource_dir: None,
                provider_overrides: std::sync::Mutex::new(HashMap::new()),
                init_context_provider: std::sync::Mutex::new(None),
                active_turns_callback: std::sync::Mutex::new(None),
                next_id: std::sync::atomic::AtomicU64::new(1),
                next_generation: std::sync::atomic::AtomicU64::new(0),
                active_generation: std::sync::atomic::AtomicU64::new(0),
                active_turns: std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                shutting_down: std::sync::atomic::AtomicBool::new(false),
                degraded: std::sync::atomic::AtomicBool::new(false),
                restart_state: std::sync::Mutex::new(super::RestartState::default()),
                startup_lock: tokio::sync::Mutex::new(()),
                pending: std::sync::Arc::new(tokio::sync::Mutex::new(HashMap::new())),
                channels: std::sync::Arc::new(tokio::sync::Mutex::new(HashMap::new())),
                process: std::sync::Arc::new(tokio::sync::Mutex::new(None)),
                on_event: std::sync::Arc::new(|_, _| {}),
                ready_timeout: Duration::from_millis(80),
                initialize_timeout: Duration::from_secs(5),
                restart_backoff_override: std::sync::Mutex::new(Some(Duration::from_millis(20))),
            }),
        };

        // 5 startup timeouts within 60s push into degraded on the 6th attempt
        for _ in 0..5 {
            assert!(sup.inner.ensure_started().await.is_err());
            assert!(!sup.is_degraded());
        }
        let err = sup.inner.ensure_started().await.unwrap_err();
        assert!(err.contains("timed out") || err.contains("degraded"));
        assert!(sup.is_degraded());

        // thread.subscribe must NOT silently bypass degraded state
        let sub_err = sup
            .send_thread_rpc(
                "thread.subscribe",
                serde_json::json!({ "threadId": "t-1" }),
                None,
            )
            .await
            .unwrap_err();
        assert!(sub_err.contains("degraded"));

        // Explicit retry_from_degraded recovers cleanly once sidecar emits ready
        fs::write(&ready_flag, "1").unwrap();
        sup.retry_from_degraded().await.unwrap();
        assert!(!sup.is_degraded());
        let list = sup
            .send_thread_rpc("thread.list", serde_json::json!({}), None)
            .await
            .unwrap();
        assert_eq!(list["items"], serde_json::json!([]));

        sup.shutdown().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn preserves_structured_error_code_and_revokes_channels_on_principal_swap() {
        assert_eq!(super::SIDECAR_READY_TIMEOUT, Duration::from_secs(8));

        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("errcode-and-revoke");
        let script = base.join("revoke-sidecar.mjs");
        fs::write(
            &script,
            r#"
import readline from "node:readline";

process.stdout.write(JSON.stringify({
  type: "ready",
  protocolVersion: 1,
  pid: process.pid,
  capabilities: ["threads"]
}) + "\n");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { ok: true } }) + "\n");
    return;
  }
  if (msg.method === "thread.subscribe") {
    process.stdout.write(JSON.stringify({
      type: "response",
      id: msg.id,
      ok: true,
      result: { subscriptionId: msg.params.subscriptionId, events: [] }
    }) + "\n");
    process.stdout.write(JSON.stringify({
      type: "event",
      event: "thread_subscription_revoked",
      payload: { threadIds: [msg.params.threadId] }
    }) + "\n");
    // Subsequent delta for revoked thread must never reach the dropped channel
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: "event",
        event: "stream_delta",
        payload: { threadId: msg.params.threadId, delta: "leaked-after-revoke" }
      }) + "\n");
    }, 30);
    return;
  }
  if (msg.method === "thread.sendTurn") {
    process.stdout.write(JSON.stringify({
      type: "response",
      id: msg.id,
      ok: false,
      code: "PRINCIPAL_MISMATCH",
      error: "Thread belongs to a different workspace principal"
    }) + "\n");
    return;
  }
  if (msg.method === "shutdown") {
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { ok: true } }) + "\n");
    process.exit(0);
  }
});
"#,
        )
        .unwrap();

        let sup = SidecarSupervisor::new(script, Arc::new(|_, _| {}));
        let received: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let received_cb = Arc::clone(&received);
        let channel = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                received_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        sup.send_thread_rpc(
            "thread.subscribe",
            serde_json::json!({ "threadId": "thread-revoked-1" }),
            Some(channel),
        )
        .await
        .unwrap();

        tokio::time::sleep(Duration::from_millis(120)).await;
        let msgs = received.lock().unwrap().clone();
        assert!(
            msgs.iter().any(|m| {
                m["type"] == "subscription_reset"
                    && m["reason"] == "principal_revoked"
                    && m["threadId"] == "thread-revoked-1"
            }),
            "expected principal_revoked subscription_reset, got: {msgs:?}"
        );
        assert!(
            !msgs.iter().any(|m| m["type"] == "stream_delta"),
            "revoked channel must not receive subsequent stream_delta: {msgs:?}"
        );

        let err = sup
            .send_thread_rpc("thread.sendTurn", serde_json::json!({ "threadId": "t1" }), None)
            .await
            .unwrap_err();
        assert!(err.contains("PRINCIPAL_MISMATCH"), "expected error code preserved in '{err}'");
        assert!(err.contains("Thread belongs to a different workspace principal"));

        sup.shutdown().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn forwards_thread_notification_events_to_on_event_callback() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("thread-notif-event");
        let script = base.join("notif-sidecar.mjs");
        fs::write(
            &script,
            r#"
import readline from "node:readline";
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, pid: process.pid, capabilities: [] }) + "\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { ok: true } }) + "\n");
    return;
  }
  if (msg.method === "thread.list") {
    process.stdout.write(JSON.stringify({
      type: "event",
      event: "thread_notification",
      payload: {
        kind: "completed",
        workspaceId: "ws-1",
        workspaceName: "Alpha",
        threadId: "thread-99",
        title: "Daily Digest",
        body: "Completed 3 items"
      }
    }) + "\n");
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { threads: [] } }) + "\n");
    return;
  }
  if (msg.method === "shutdown") {
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { ok: true } }) + "\n");
    process.exit(0);
  }
});
"#,
        )
        .unwrap();

        let captured: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let captured_cb = Arc::clone(&captured);
        let sup = SidecarSupervisor::new(
            script,
            Arc::new(move |ev, payload| {
                captured_cb.lock().unwrap().push((ev, payload));
            }),
        );

        sup.send_thread_rpc("thread.list", serde_json::json!({}), None)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;

        let events = captured.lock().unwrap().clone();
        assert!(events.iter().any(|(ev, payload)| {
            ev == "thread_notification"
                && payload["kind"] == "completed"
                && payload["threadId"] == "thread-99"
                && payload["workspaceId"] == "ws-1"
        }));

        sup.shutdown().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sidecar_init_context_debug_redacts_byok_credentials_and_delivers_over_initialize_and_push()
    {
        let mut init_ctx = SidecarInitContext {
            app_data_dir: PathBuf::from("/tmp/app"),
            data_dir: PathBuf::from("/tmp/data"),
            ..Default::default()
        };
        init_ctx
            .byok_credentials
            .insert("anthropic".to_string(), "sk-ant-secret-xyz-9999".to_string());
        init_ctx
            .byok_credentials
            .insert("openai".to_string(), "sk-proj-secret-abc-8888".to_string());
        let dbg = format!("{init_ctx:?}");
        assert!(!dbg.contains("sk-ant-secret-xyz-9999"));
        assert!(!dbg.contains("sk-proj-secret-abc-8888"));
        assert!(dbg.contains("anthropic"));
        assert!(dbg.contains("[REDACTED]"));

        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("byok-delivery");
        let script = base.join("byok-sidecar.mjs");
        let log_file = base.join("seen-byok.json");
        fs::write(
            &script,
            format!(
                r#"
import fs from "node:fs";
import readline from "node:readline";
process.stdout.write(JSON.stringify({{ type: "ready", protocolVersion: 1, pid: process.pid, capabilities: [] }}) + "\n");
const seen = {{ init: null, updates: [] }};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    seen.init = msg.params.byokCredentials ?? null;
    fs.writeFileSync({log_path}, JSON.stringify(seen));
    process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
    return;
  }}
  if (msg.method === "set_byok_credentials") {{
    seen.updates.push(msg.params.credentials ?? null);
    fs.writeFileSync({log_path}, JSON.stringify(seen));
    process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
    return;
  }}
  if (msg.method === "shutdown") {{
    process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
    process.exit(0);
  }}
}});
"#,
                log_path = serde_json::to_string(&log_file.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();

        let sup = SidecarSupervisor::new(script, Arc::new(|_, _| {}));
        let base_for_ctx = base.clone();
        sup.set_init_context_provider(Arc::new(move || {
            let mut creds = HashMap::new();
            creds.insert("anthropic".to_string(), "sk-ant-secret-xyz-9999".to_string());
            creds.insert("openai".to_string(), "sk-proj-secret-abc-8888".to_string());
            SidecarInitContext {
                app_data_dir: base_for_ctx.clone(),
                data_dir: base_for_ctx.clone(),
                byok_credentials: creds,
                ..Default::default()
            }
        }));

        sup.send_command("set_byok_credentials", serde_json::json!({ "credentials": { "anthropic": "sk-ant-secret-xyz-9999" } }))
            .await
            .unwrap();

        let mut push_map = HashMap::new();
        push_map.insert("anthropic".to_string(), Some("sk-ant-updated-1111".to_string()));
        push_map.insert("openai".to_string(), None);
        sup.push_byok_credentials(push_map).await.unwrap();

        let recorded: Value = serde_json::from_str(&fs::read_to_string(&log_file).unwrap()).unwrap();
        assert_eq!(recorded["init"]["anthropic"], "sk-ant-secret-xyz-9999");
        assert_eq!(recorded["init"]["openai"], "sk-proj-secret-abc-8888");
        assert_eq!(
            recorded["updates"][1]["anthropic"],
            "sk-ant-updated-1111"
        );
        assert!(recorded["updates"][1]["openai"].is_null());

        sup.shutdown().await;
        let _ = fs::remove_dir_all(&base);
    }
}
