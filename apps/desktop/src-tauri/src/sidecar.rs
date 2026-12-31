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
pub const SIDECAR_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScopedGrantedFolder {
    pub workspace_connection_id: String,
    #[serde(default)]
    pub member_id: String,
    pub path: String,
}

#[derive(Clone, Default)]
pub struct SidecarInitContext {
    pub app_data_dir: PathBuf,
    pub data_dir: PathBuf,
    pub provider_overrides: HashMap<String, String>,
    pub workspaces: Vec<SidecarWorkspacePayload>,
    pub granted_folders: Vec<String>,
    pub scoped_granted_folders: Vec<ScopedGrantedFolder>,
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
            .field("scoped_granted_folders", &self.scoped_granted_folders)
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

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
struct WindowsJobObject {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
// SAFETY: A Windows Job Object HANDLE is an OS kernel handle safe to pass and close across threads.
unsafe impl Send for WindowsJobObject {}
#[cfg(windows)]
unsafe impl Sync for WindowsJobObject {}

#[cfg(windows)]
impl WindowsJobObject {
    fn new_kill_on_close() -> Option<Self> {
        use std::mem::size_of;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        };

        // SAFETY: Null security attributes and name create an anonymous job object.
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: `info` is properly initialized and sized for `JobObjectExtendedLimitInformation`.
        let ok = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            unsafe {
                let _ = CloseHandle(handle);
            }
            return None;
        }
        Some(Self { handle })
    }

    fn assign_child(&self, child: &Child) {
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        if let Some(raw_handle) = child.raw_handle() {
            // SAFETY: Both handles are valid OS handles owned by `self` and `child`.
            unsafe {
                let _ = AssignProcessToJobObject(self.handle, raw_handle);
            }
        }
    }

    fn terminate(&self) {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        // SAFETY: `self.handle` is a valid Job Object handle.
        unsafe {
            let _ = TerminateJobObject(self.handle, 1);
        }
    }
}

#[cfg(windows)]
impl Drop for WindowsJobObject {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        if !self.handle.is_null() {
            // SAFETY: `self.handle` is owned exclusively by this guard.
            unsafe {
                let _ = CloseHandle(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

struct RunningSidecar {
    generation: u64,
    pid: Option<u32>,
    stdin: ChildStdin,
    child: Child,
    initialized: bool,
    #[cfg(windows)]
    job: Option<WindowsJobObject>,
}

impl Drop for RunningSidecar {
    fn drop(&mut self) {
        #[cfg(windows)]
        if let Some(ref job) = self.job {
            job.terminate();
        }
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

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct WorkspaceChannelSubKey {
    generation: u64,
    subscription_id: String,
    workspace_connection_id: String,
}

enum PendingSubscription {
    Thread {
        generation: u64,
        thread_id: String,
        subscription_id: String,
        channel: tauri::ipc::Channel<Value>,
    },
    Workspace {
        generation: u64,
        workspace_connection_id: String,
        subscription_id: String,
        channel: tauri::ipc::Channel<Value>,
    },
}

struct PendingRpc {
    generation: u64,
    tx: oneshot::Sender<Result<Value, String>>,
    pending_sub: Option<PendingSubscription>,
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

#[derive(Debug, Clone, Copy)]
struct LocalWebProcessTarget {
    generation: u64,
    pid: u32,
    pgid: Option<u32>,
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
    shutdown_notify: tokio::sync::Notify,
    degraded: AtomicBool,
    restart_state: std::sync::Mutex<RestartState>,
    startup_lock: Mutex<()>,
    pending: Arc<Mutex<HashMap<String, PendingRpc>>>,
    channels: Arc<Mutex<HashMap<ChannelSubKey, tauri::ipc::Channel<Value>>>>,
    workspace_channels: Arc<Mutex<HashMap<WorkspaceChannelSubKey, tauri::ipc::Channel<Value>>>>,
    process: Arc<Mutex<Option<RunningSidecar>>>,
    active_pid: std::sync::Mutex<Option<(u64, Option<u32>)>>,
    local_web_process: std::sync::Mutex<Option<LocalWebProcessTarget>>,
    on_event: SidecarEventCallback,
    ready_timeout: Duration,
    initialize_timeout: Duration,
    #[cfg(test)]
    restart_backoff_override: std::sync::Mutex<Option<Duration>>,
}

impl Drop for SidecarInner {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.local_web_process.lock()
            && let Some(target) = guard.take()
        {
            signal_local_web_target(target, 9);
        }
    }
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
    fn getuid() -> u32;
}

fn send_signal_to_process_group(pid: u32, sig: i32) {
    #[cfg(unix)]
    {
        if pid > 1 && pid <= i32::MAX as u32 {
            // SAFETY: Negative PID targets the child's isolated process group created via `process_group(0)`.
            // Guarding `pid > 1` guarantees we never pass `-1` (which signals all user processes).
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

#[cfg(unix)]
fn is_unix_pid_alive(pid: u32) -> bool {
    if pid <= 1 || pid > i32::MAX as u32 {
        return false;
    }
    // SAFETY: `kill(pid, 0)` checks existence without sending a signal.
    let rc = unsafe { kill(pid as std::ffi::c_int, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(1) // EPERM
}

#[cfg(unix)]
fn parse_ps_local_web_identity(stdout: &str, pid: u32, expected_pgid: Option<u32>) -> bool {
    let Some(line) = stdout.lines().find(|l| !l.trim().is_empty()) else {
        return false;
    };
    let mut parts = line.split_whitespace();
    let Some(uid_str) = parts.next() else {
        return false;
    };
    let Some(pgid_str) = parts.next() else {
        return false;
    };
    let Ok(proc_uid) = uid_str.parse::<u32>() else {
        return false;
    };
    let Ok(proc_pgid) = pgid_str.parse::<u32>() else {
        return false;
    };
    // SAFETY: `getuid()` has no preconditions and is thread-safe.
    let my_uid = unsafe { getuid() };
    if proc_uid != my_uid {
        return false;
    }
    let target_pgid = expected_pgid.unwrap_or(pid);
    if proc_pgid <= 1 || proc_pgid != target_pgid {
        return false;
    }
    let comm_raw = parts.collect::<Vec<_>>().join(" ");
    let base = Path::new(comm_raw.trim())
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(comm_raw.trim())
        .to_ascii_lowercase();
    base == "node"
        || base.starts_with("node")
        || base.contains("owneverything")
        || base == "tsx"
        || base == "bun"
}

#[cfg(unix)]
fn verify_local_web_process_identity_bounded_sync(
    ps_bin: &str,
    pid: u32,
    expected_pgid: Option<u32>,
    max_wait: Duration,
) -> bool {
    use std::io::Read;
    use std::process::{Command as StdCommand, Stdio};

    if pid <= 1 || pid > i32::MAX as u32 {
        return false;
    }
    if let Some(pgid) = expected_pgid
        && (pgid <= 1 || pgid != pid)
    {
        return false;
    }
    let Ok(mut child) = StdCommand::new(ps_bin)
        .args(["-p", &pid.to_string(), "-o", "uid=,pgid=,comm="])
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    let deadline = std::time::Instant::now() + max_wait;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return false;
                }
                let mut stdout_buf = String::new();
                if let Some(mut out) = child.stdout.take() {
                    let _ = out.read_to_string(&mut stdout_buf);
                }
                return parse_ps_local_web_identity(&stdout_buf, pid, expected_pgid);
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.try_wait();
                    return false;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => {
                let _ = child.kill();
                return false;
            }
        }
    }
}

#[cfg(all(unix, test))]
fn verify_local_web_process_identity(pid: u32, expected_pgid: Option<u32>) -> bool {
    verify_local_web_process_identity_bounded_sync(
        "ps",
        pid,
        expected_pgid,
        Duration::from_millis(250),
    )
}

#[cfg(unix)]
async fn verify_local_web_process_identity_bounded_with_ps(
    ps_bin: &str,
    pid: u32,
    expected_pgid: Option<u32>,
    deadline: tokio::time::Instant,
) -> bool {
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;

    if pid <= 1 || pid > i32::MAX as u32 {
        return false;
    }
    if let Some(pgid) = expected_pgid
        && (pgid <= 1 || pgid != pid)
    {
        return false;
    }
    if tokio::time::Instant::now() >= deadline {
        return false;
    }
    let mut cmd = tokio::process::Command::new(ps_bin);
    cmd.args(["-p", &pid.to_string(), "-o", "uid=,pgid=,comm="])
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    let stdout_pipe = child.stdout.take();
    let timed = tokio::time::timeout_at(deadline, async {
        let read_fut = async {
            let mut buf = Vec::new();
            if let Some(mut out) = stdout_pipe {
                let _ = out.read_to_end(&mut buf).await;
            }
            buf
        };
        let (status_res, buf) = tokio::join!(child.wait(), read_fut);
        let status = status_res.ok()?;
        status.success().then_some(buf)
    })
    .await;

    match timed {
        Ok(Some(buf)) => {
            parse_ps_local_web_identity(&String::from_utf8_lossy(&buf), pid, expected_pgid)
        }
        Ok(None) => false,
        Err(_) => {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(50), child.wait()).await;
            false
        }
    }
}

fn parse_local_web_process_target(generation: u64, payload: &Value) -> Option<LocalWebProcessTarget> {
    let pid = payload
        .get("pid")
        .and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok())
        .filter(|&p| p > 1 && p <= i32::MAX as u32)?;
    let pgid_val = payload.get("pgid");
    let pgid = match pgid_val {
        None | Some(Value::Null) => {
            #[cfg(unix)]
            {
                return None;
            }
            #[cfg(not(unix))]
            None
        }
        Some(v) => {
            let parsed = v
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .filter(|&g| g > 1 && g <= i32::MAX as u32 && g == pid)?;
            Some(parsed)
        }
    };
    Some(LocalWebProcessTarget {
        generation,
        pid,
        pgid,
    })
}

fn send_verified_local_web_signal(target: LocalWebProcessTarget, sig: i32) {
    if target.pid <= 1 || target.pid > i32::MAX as u32 {
        return;
    }
    #[cfg(unix)]
    {
        if let Some(pgid) = target.pgid {
            send_signal_to_process_group(pgid, sig);
        } else {
            // SAFETY: validated pid > 1 and <= i32::MAX and verified process identity.
            unsafe {
                let _ = kill(target.pid as std::ffi::c_int, sig as std::ffi::c_int);
            }
        }
    }
    #[cfg(not(unix))]
    let _ = (target, sig);
}

fn signal_local_web_target(target: LocalWebProcessTarget, sig: i32) {
    if target.pid <= 1 || target.pid > i32::MAX as u32 {
        return;
    }
    #[cfg(unix)]
    {
        if !verify_local_web_process_identity_bounded_sync(
            "ps",
            target.pid,
            target.pgid,
            Duration::from_millis(100),
        ) {
            return;
        }
        send_verified_local_web_signal(target, sig);
    }
    #[cfg(not(unix))]
    let _ = (target, sig);
}

async fn terminate_local_web_target_with_ps(
    target: LocalWebProcessTarget,
    grace: Duration,
    deadline: tokio::time::Instant,
    ps_bin: &str,
) -> bool {
    #[cfg(unix)]
    {
        if target.pid <= 1 || target.pid > i32::MAX as u32 {
            return true;
        }
        if !is_unix_pid_alive(target.pid) {
            return true;
        }
        if !verify_local_web_process_identity_bounded_with_ps(
            ps_bin,
            target.pid,
            target.pgid,
            deadline,
        )
        .await
        {
            return false;
        }
        if !grace.is_zero() && tokio::time::Instant::now() < deadline {
            send_verified_local_web_signal(target, 15); // SIGTERM
            let term_deadline = deadline.min(tokio::time::Instant::now() + grace);
            while tokio::time::Instant::now() < term_deadline {
                if !is_unix_pid_alive(target.pid) {
                    return true;
                }
                let remaining = term_deadline.saturating_duration_since(tokio::time::Instant::now());
                tokio::time::sleep(remaining.min(Duration::from_millis(15))).await;
            }
        }
        send_verified_local_web_signal(target, 9); // SIGKILL
        let kill_deadline =
            deadline.min(tokio::time::Instant::now() + Duration::from_millis(150));
        while tokio::time::Instant::now() < kill_deadline {
            if !is_unix_pid_alive(target.pid) {
                return true;
            }
            let remaining = kill_deadline.saturating_duration_since(tokio::time::Instant::now());
            tokio::time::sleep(remaining.min(Duration::from_millis(15))).await;
        }
        !is_unix_pid_alive(target.pid)
    }
    #[cfg(not(unix))]
    {
        let _ = (target, grace, deadline, ps_bin);
        true
    }
}

async fn terminate_local_web_target(
    target: LocalWebProcessTarget,
    grace: Duration,
    deadline: tokio::time::Instant,
) -> bool {
    terminate_local_web_target_with_ps(target, grace, deadline, "ps").await
}

async fn terminate_process_tree_with_reap(
    pid: Option<u32>,
    child: &mut Child,
    grace: Duration,
    reap_wait: Duration,
) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }

    if !grace.is_zero() {
        if let Some(raw_pid) = pid {
            send_signal_to_process_group(raw_pid, 15); // SIGTERM
        } else {
            let _ = child.start_kill();
        }

        if tokio::time::timeout(grace, child.wait()).await.is_ok() {
            return;
        }
    }

    if let Some(raw_pid) = pid {
        send_signal_to_process_group(raw_pid, 9); // SIGKILL
    }
    let _ = child.start_kill();
    let effective_reap = reap_wait.max(Duration::from_millis(200));
    let _ = tokio::time::timeout(effective_reap, child.wait()).await;
}

async fn terminate_process_tree(pid: Option<u32>, child: &mut Child, grace: Duration) {
    terminate_process_tree_with_reap(pid, child, grace, Duration::from_millis(500)).await;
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

const SAFE_SIDECAR_WINDOWS_ENV_ALLOWLIST: &[&str] = &[
    "SYSTEMROOT",
    "COMSPEC",
    "USERPROFILE",
    "TEMP",
    "TMP",
    "PATHEXT",
    "APPDATA",
    "LOCALAPPDATA",
    "WINDIR",
    "SYSTEMDRIVE",
    "HOMEDRIVE",
    "HOMEPATH",
];

pub fn is_allowed_sidecar_env_key(key: &str, is_windows: bool) -> bool {
    if is_windows {
        SAFE_SIDECAR_ENV_ALLOWLIST
            .iter()
            .any(|k| k.eq_ignore_ascii_case(key))
            || SAFE_SIDECAR_WINDOWS_ENV_ALLOWLIST
                .iter()
                .any(|k| k.eq_ignore_ascii_case(key))
    } else {
        SAFE_SIDECAR_ENV_ALLOWLIST.contains(&key)
    }
}

pub fn sanitize_sidecar_node_env_with_vars(
    cmd: &mut Command,
    is_release: bool,
    ambient_vars: &[(String, String)],
) {
    cmd.env_clear();

    for (key, val) in ambient_vars {
        let allowed_base = is_allowed_sidecar_env_key(key, cfg!(windows));
        let allowed_debug_desktop =
            !is_release && key.starts_with("OWNEVERYTHING_DESKTOP_");

        if allowed_base || allowed_debug_desktop {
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
    fn dispose_pending_sub(&self, sub: Option<PendingSubscription>) {
        if let Some(sub) = sub
            && self.shutting_down.load(Ordering::SeqCst)
        {
            std::mem::forget(sub);
        }
    }

    fn dispose_channel(&self, ch: tauri::ipc::Channel<Value>) {
        if self.shutting_down.load(Ordering::SeqCst) {
            std::mem::forget(ch);
        }
    }

    fn emit_status(&self, status: &str, generation: u64, restart_count: Option<usize>, error: Option<String>) {
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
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
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let cb = self
            .active_turns_callback
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().cloned());
        if let Some(cb) = cb {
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
        self.write_command_for_generation_with_sub(
            expected_generation,
            method,
            params,
            timeout,
            None,
        )
        .await
    }

    async fn write_command_for_generation_with_sub(
        &self,
        expected_generation: u64,
        method: &str,
        params: Value,
        timeout: Duration,
        pending_sub: Option<PendingSubscription>,
    ) -> Result<Value, String> {
        let deadline = tokio::time::Instant::now() + timeout;
        let id = format!("cmd-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        let payload = serde_json::json!({
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line = match serde_json::to_string(&payload) {
            Ok(s) => s,
            Err(e) => {
                self.dispose_pending_sub(pending_sub);
                return Err(format!("Failed to serialize sidecar command: {e}"));
            }
        };
        line.push('\n');

        let (tx, rx) = oneshot::channel();
        {
            let Ok(mut pending) = tokio::time::timeout_at(deadline, self.pending.lock()).await
            else {
                self.dispose_pending_sub(pending_sub);
                return Err(format!(
                    "Sidecar command '{method}' timed out acquiring pending lock"
                ));
            };
            pending.insert(
                id.clone(),
                PendingRpc {
                    generation: expected_generation,
                    tx,
                    pending_sub,
                },
            );
        }

        let write_res: Result<(), String> = async {
            let Ok(mut guard) = tokio::time::timeout_at(deadline, self.process.lock()).await else {
                return Err(format!("Sidecar command '{method}' timed out acquiring process lock"));
            };
            let Some(running) = guard.as_mut() else {
                return Err("Sidecar is not running".to_string());
            };
            if running.generation != expected_generation {
                let active_gen = running.generation;
                return Err(format!(
                    "Sidecar generation mismatch (expected {expected_generation}, active {active_gen})"
                ));
            }
            match tokio::time::timeout_at(deadline, running.stdin.write_all(line.as_bytes())).await {
                Ok(Ok(())) => {}
                Ok(Err(err)) => return Err(format!("Failed to write to sidecar stdin: {err}")),
                Err(_) => return Err(format!("Sidecar command '{method}' timed out writing stdin")),
            }
            match tokio::time::timeout_at(deadline, running.stdin.flush()).await {
                Ok(Ok(())) => Ok(()),
                Ok(Err(err)) => Err(format!("Failed to flush sidecar stdin: {err}")),
                Err(_) => Err(format!("Sidecar command '{method}' timed out flushing stdin")),
            }
        }
        .await;

        if let Err(err) = write_res {
            if let Ok(mut pending) = self.pending.try_lock() {
                if let Some(removed) = pending.remove(&id) {
                    self.dispose_pending_sub(removed.pending_sub);
                }
            } else {
                let _ = tokio::time::timeout(Duration::from_millis(50), async {
                    if let Some(removed) = self.pending.lock().await.remove(&id) {
                        self.dispose_pending_sub(removed.pending_sub);
                    }
                })
                .await;
            }
            return Err(err);
        }

        match tokio::time::timeout_at(deadline, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Sidecar response channel closed".to_string()),
            Err(_) => {
                if let Ok(mut pending) = self.pending.try_lock() {
                    if let Some(removed) = pending.remove(&id) {
                        self.dispose_pending_sub(removed.pending_sub);
                    }
                } else {
                    let _ = tokio::time::timeout(Duration::from_millis(50), async {
                        if let Some(removed) = self.pending.lock().await.remove(&id) {
                            self.dispose_pending_sub(removed.pending_sub);
                        }
                    })
                    .await;
                }
                Err(format!("Sidecar command '{method}' timed out"))
            }
        }
    }

    async fn fail_generation_pending(&self, generation: u64, reason: &str) {
        let is_shutdown = self.shutting_down.load(Ordering::SeqCst);
        let mut map = self.pending.lock().await;
        let stale_ids: Vec<String> = map
            .iter()
            .filter_map(|(id, entry)| (entry.generation == generation).then_some(id.clone()))
            .collect();
        for id in stale_ids {
            if let Some(entry) = map.remove(&id) {
                if is_shutdown {
                    // During terminal RunEvent::Exit, dropping a Tauri Channel invokes
                    // webview.eval("{ end: true }") against the closing main WebView.
                    std::mem::forget(entry.pending_sub);
                }
                let _ = entry.tx.send(Err(reason.to_string()));
            }
        }
    }

    async fn clear_generation_channels(&self, generation: u64) {
        let is_shutdown = self.shutting_down.load(Ordering::SeqCst);
        {
            let mut map = self.channels.lock().await;
            let stale_keys: Vec<ChannelSubKey> = map
                .keys()
                .filter(|k| k.generation == generation)
                .cloned()
                .collect();
            for key in stale_keys {
                if let Some(ch) = map.remove(&key)
                    && is_shutdown
                {
                    std::mem::forget(ch);
                }
            }
        }
        {
            let mut ws_map = self.workspace_channels.lock().await;
            let stale_ws_keys: Vec<WorkspaceChannelSubKey> = ws_map
                .keys()
                .filter(|k| k.generation == generation)
                .cloned()
                .collect();
            for key in stale_ws_keys {
                if let Some(ch) = ws_map.remove(&key)
                    && is_shutdown
                {
                    std::mem::forget(ch);
                }
            }
        }
    }

    async fn reset_generation_channels(&self, generation: u64, reason: &str) {
        {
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
        {
            let mut ws_map = self.workspace_channels.lock().await;
            let stale_ws_keys: Vec<WorkspaceChannelSubKey> = ws_map
                .keys()
                .filter(|k| k.generation == generation)
                .cloned()
                .collect();
            for key in stale_ws_keys {
                if let Some(ch) = ws_map.remove(&key) {
                    let _ = ch.send(serde_json::json!({
                        "type": "subscription_reset",
                        "reason": reason,
                        "generation": generation,
                        "subscriptionId": key.subscription_id,
                        "workspaceConnectionId": key.workspace_connection_id,
                    }));
                }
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
        if let Ok(mut pid_guard) = self.active_pid.lock()
            && pid_guard.is_some_and(|(g, _)| g == generation)
        {
            *pid_guard = None;
        }
        if let Some(mut running) = taken {
            terminate_process_tree(running.pid, &mut running.child, Duration::from_millis(500))
                .await;
        }
        self.fail_generation_pending(generation, "Sidecar startup aborted")
            .await;
        if self.shutting_down.load(Ordering::SeqCst) {
            self.clear_generation_channels(generation).await;
        } else {
            self.reset_generation_channels(generation, "sidecar_startup_failed")
                .await;
        }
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
            tokio::select! {
                biased;
                _ = self.shutdown_notify.notified() => {}
                _ = tokio::time::sleep(wait_dur) => {}
            }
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
        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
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

        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("Sidecar is shutting down".to_string());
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
        #[cfg(windows)]
        let child_job = WindowsJobObject::new_kill_on_close();
        #[cfg(windows)]
        if let Some(ref job) = child_job {
            job.assign_child(&child);
        }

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
            if self.shutting_down.load(Ordering::SeqCst) {
                drop(guard);
                #[cfg(windows)]
                if let Some(ref job) = child_job {
                    job.terminate();
                }
                terminate_process_tree(child_pid, &mut child, Duration::from_millis(250)).await;
                return Err("Sidecar is shutting down".to_string());
            }
            if let Ok(mut pid_guard) = self.active_pid.lock() {
                *pid_guard = Some((generation, child_pid));
            }
            *guard = Some(RunningSidecar {
                generation,
                pid: child_pid,
                stdin,
                child,
                initialized: false,
                #[cfg(windows)]
                job: child_job,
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
            "scopedGrantedFolders": init_ctx.scoped_granted_folders,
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

        let aborted_for_shutdown = {
            let mut guard = self.process.lock().await;
            if self.shutting_down.load(Ordering::SeqCst) {
                guard
                    .as_ref()
                    .is_some_and(|r| r.generation == generation)
                    .then(|| guard.take())
                    .flatten()
            } else {
                let Some(running) = guard.as_mut() else {
                    return Err("Sidecar exited during initialization".to_string());
                };
                if running.generation != generation {
                    return Err(
                        "Sidecar generation was superseded during initialization".to_string()
                    );
                }
                running.initialized = true;
                None
            }
        };
        if let Some(mut running) = aborted_for_shutdown {
            if let Ok(mut pid_guard) = self.active_pid.lock()
                && pid_guard.is_some_and(|(g, _)| g == generation)
            {
                *pid_guard = None;
            }
            terminate_process_tree(running.pid, &mut running.child, Duration::from_millis(250))
                .await;
            self.fail_generation_pending(generation, "Sidecar shut down")
                .await;
            self.clear_generation_channels(generation).await;
            return Err("Sidecar is shutting down".to_string());
        }
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("Sidecar is shutting down".to_string());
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
                        if let Some(sub) = entry.pending_sub {
                            if self.shutting_down.load(Ordering::SeqCst) {
                                self.dispose_pending_sub(Some(sub));
                            } else {
                                self.promote_pending_subscription(my_generation, sub, &result)
                                    .await;
                            }
                        }
                        let _ = entry.tx.send(Ok(result));
                    } else {
                        self.dispose_pending_sub(entry.pending_sub);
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
                if !self.shutting_down.load(Ordering::SeqCst) {
                    self.dispatch_channel_notification(
                        my_generation,
                        "stream_delta",
                        thread_id,
                        payload,
                    )
                    .await;
                }
            }
            InboundMessage::ThreadEvent { thread_id, payload } => {
                if !self.shutting_down.load(Ordering::SeqCst) {
                    self.dispatch_channel_notification(
                        my_generation,
                        "thread_event",
                        thread_id,
                        payload,
                    )
                    .await;
                }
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
                    if !self.shutting_down.load(Ordering::SeqCst) {
                        self.dispatch_channel_notification(my_generation, &event, None, payload)
                            .await;
                    }
                }
                "workspace_thread_updated" | "workspace_thread_removed" => {
                    if !self.shutting_down.load(Ordering::SeqCst) {
                        self.dispatch_workspace_channel_notification(my_generation, &event, payload)
                            .await;
                    }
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

                    let mut workspace_ids: Vec<String> = payload
                        .get("workspaceConnectionIds")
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
                    if let Some(single_ws_id) = payload
                        .get("workspaceConnectionId")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        workspace_ids.push(single_ws_id.to_string());
                    }

                    self.revoke_subscriptions(my_generation, &thread_ids, &workspace_ids)
                        .await;
                }
                "local_web_process" => {
                    let parsed = parse_local_web_process_target(my_generation, &payload);
                    let is_shutting_down = self.shutting_down.load(Ordering::SeqCst);
                    let exited_pid = payload
                        .get("exitedPid")
                        .and_then(|v| v.as_u64())
                        .and_then(|n| u32::try_from(n).ok());
                    if let Ok(mut guard) = self.local_web_process.lock() {
                        if let Some(target) = parsed {
                            *guard = Some(target);
                        } else if !is_shutting_down
                            && payload.get("pid").is_none_or(Value::is_null)
                            && guard.as_ref().is_some_and(|t| {
                                t.generation == my_generation
                                    && exited_pid.is_none_or(|ep| ep == t.pid)
                            })
                        {
                            *guard = None;
                        }
                    }
                }
                _ => {
                    if !self.shutting_down.load(Ordering::SeqCst) {
                        (self.on_event)(event, payload);
                    }
                }
            },
        }
    }

    async fn promote_pending_subscription(
        &self,
        expected_generation: u64,
        sub: PendingSubscription,
        result: &Value,
    ) {
        if self.shutting_down.load(Ordering::SeqCst)
            || self.active_generation.load(Ordering::SeqCst) != expected_generation
        {
            self.dispose_pending_sub(Some(sub));
            return;
        }
        let confirmed_sub_id = result
            .get("subscriptionId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        match sub {
            PendingSubscription::Thread {
                generation,
                thread_id,
                subscription_id,
                channel,
            } => {
                if generation != expected_generation {
                    self.dispose_channel(channel);
                    return;
                }
                let final_sub_id = confirmed_sub_id.unwrap_or(subscription_id);
                let mut map = self.channels.lock().await;
                let replaced_keys: Vec<ChannelSubKey> = map
                    .keys()
                    .filter(|k| k.generation == generation && k.thread_id == thread_id)
                    .cloned()
                    .collect();
                for k in replaced_keys {
                    if let Some(old_ch) = map.remove(&k) {
                        self.dispose_channel(old_ch);
                    }
                }
                map.insert(
                    ChannelSubKey {
                        generation,
                        subscription_id: final_sub_id,
                        thread_id,
                    },
                    channel,
                );
            }
            PendingSubscription::Workspace {
                generation,
                workspace_connection_id,
                subscription_id,
                channel,
            } => {
                if generation != expected_generation {
                    self.dispose_channel(channel);
                    return;
                }
                let final_sub_id = confirmed_sub_id.unwrap_or(subscription_id);
                let mut map = self.workspace_channels.lock().await;
                let replaced_keys: Vec<WorkspaceChannelSubKey> = map
                    .keys()
                    .filter(|k| {
                        k.generation == generation
                            && k.workspace_connection_id == workspace_connection_id
                    })
                    .cloned()
                    .collect();
                for k in replaced_keys {
                    if let Some(old_ch) = map.remove(&k) {
                        self.dispose_channel(old_ch);
                    }
                }
                map.insert(
                    WorkspaceChannelSubKey {
                        generation,
                        subscription_id: final_sub_id,
                        workspace_connection_id,
                    },
                    channel,
                );
            }
        }
    }

    async fn revoke_subscriptions(
        &self,
        generation: u64,
        thread_ids: &[String],
        workspace_ids: &[String],
    ) {
        if (thread_ids.is_empty() && workspace_ids.is_empty())
            || self.active_generation.load(Ordering::SeqCst) != generation
        {
            return;
        }
        let is_shutdown = self.shutting_down.load(Ordering::SeqCst);
        let revoked_pending: Vec<(PendingRpc, &'static str)> = {
            let mut pending = self.pending.lock().await;
            let matched_ids: Vec<(String, &'static str)> = pending
                .iter()
                .filter_map(|(id, entry)| {
                    if entry.generation != generation {
                        return None;
                    }
                    match entry.pending_sub.as_ref() {
                        Some(PendingSubscription::Thread { thread_id, .. })
                            if thread_ids.iter().any(|tid| tid == thread_id) =>
                        {
                            Some((id.clone(), "PRINCIPAL_MISMATCH"))
                        }
                        Some(PendingSubscription::Workspace {
                            workspace_connection_id,
                            ..
                        }) if workspace_ids
                            .iter()
                            .any(|ws_id| ws_id == workspace_connection_id) =>
                        {
                            Some((id.clone(), "WORKSPACE_REVOKED"))
                        }
                        _ => None,
                    }
                })
                .collect();
            matched_ids
                .into_iter()
                .filter_map(|(id, code)| pending.remove(&id).map(|entry| (entry, code)))
                .collect()
        };
        for (entry, code) in revoked_pending {
            self.dispose_pending_sub(entry.pending_sub);
            let rpc_err = SidecarRpcError {
                code: Some(code.to_string()),
                message: "Subscription revoked before authorization".to_string(),
            };
            let _ = entry.tx.send(Err(rpc_err.to_string()));
        }
        if !thread_ids.is_empty() {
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
                    if is_shutdown || self.shutting_down.load(Ordering::SeqCst) {
                        std::mem::forget(ch);
                    } else {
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
        }
        if !workspace_ids.is_empty() {
            let mut ws_map = self.workspace_channels.lock().await;
            let revoked_ws_keys: Vec<WorkspaceChannelSubKey> = ws_map
                .keys()
                .filter(|k| {
                    k.generation == generation
                        && workspace_ids
                            .iter()
                            .any(|ws_id| ws_id == &k.workspace_connection_id)
                })
                .cloned()
                .collect();
            for key in revoked_ws_keys {
                if let Some(ch) = ws_map.remove(&key) {
                    if is_shutdown || self.shutting_down.load(Ordering::SeqCst) {
                        std::mem::forget(ch);
                    } else {
                        let _ = ch.send(serde_json::json!({
                            "type": "subscription_reset",
                            "reason": "principal_revoked",
                            "generation": generation,
                            "subscriptionId": key.subscription_id,
                            "workspaceConnectionId": key.workspace_connection_id,
                        }));
                    }
                }
            }
        }
    }

    async fn dispatch_workspace_channel_notification(
        &self,
        generation: u64,
        kind: &str,
        payload: Value,
    ) {
        if self.shutting_down.load(Ordering::SeqCst)
            || self.active_generation.load(Ordering::SeqCst) != generation
        {
            return;
        }
        let ws_conn_id = payload
            .get("workspaceConnectionId")
            .or_else(|| {
                payload
                    .get("thread")
                    .and_then(|t| t.get("workspaceConnectionId"))
            })
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let Some(ws_id) = ws_conn_id else {
            return;
        };

        let targets: Vec<(WorkspaceChannelSubKey, tauri::ipc::Channel<Value>)> = {
            let map = self.workspace_channels.lock().await;
            map.iter()
                .filter(|(k, _)| k.generation == generation && k.workspace_connection_id == ws_id)
                .map(|(k, ch)| (k.clone(), ch.clone()))
                .collect()
        };

        if targets.is_empty() {
            return;
        }

        let mut failed_keys = Vec::new();
        for (key, channel) in targets {
            if self.shutting_down.load(Ordering::SeqCst) {
                return;
            }
            let mut obj = payload.as_object().cloned().unwrap_or_default();
            obj.insert("type".to_string(), Value::String(kind.to_string()));
            obj.insert(
                "workspaceConnectionId".to_string(),
                Value::String(ws_id.clone()),
            );
            obj.insert(
                "subscriptionId".to_string(),
                Value::String(key.subscription_id.clone()),
            );
            if channel.send(Value::Object(obj)).is_err() {
                failed_keys.push(key);
            }
        }

        if !failed_keys.is_empty() && !self.shutting_down.load(Ordering::SeqCst) {
            let mut map = self.workspace_channels.lock().await;
            for key in failed_keys {
                map.remove(&key);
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
        if self.shutting_down.load(Ordering::SeqCst)
            || self.active_generation.load(Ordering::SeqCst) != generation
        {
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
        let is_shutdown = self.shutting_down.load(Ordering::SeqCst);
        let pending_reason = if is_shutdown {
            "Sidecar shut down"
        } else {
            "Sidecar process exited unexpectedly"
        };
        self.fail_generation_pending(exited_generation, pending_reason)
            .await;
        if is_shutdown {
            self.clear_generation_channels(exited_generation).await;
        } else {
            self.reset_generation_channels(exited_generation, "sidecar_restarted")
                .await;
        }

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
        if let Ok(mut pid_guard) = self.active_pid.lock()
            && pid_guard.is_some_and(|(g, _)| g == exited_generation)
        {
            *pid_guard = None;
        }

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
                shutdown_notify: tokio::sync::Notify::new(),
                degraded: AtomicBool::new(false),
                restart_state: std::sync::Mutex::new(RestartState::default()),
                startup_lock: Mutex::new(()),
                pending: Arc::new(Mutex::new(HashMap::new())),
                channels: Arc::new(Mutex::new(HashMap::new())),
                workspace_channels: Arc::new(Mutex::new(HashMap::new())),
                process: Arc::new(Mutex::new(None)),
                active_pid: std::sync::Mutex::new(None),
                local_web_process: std::sync::Mutex::new(None),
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

    pub async fn set_granted_folders(
        &self,
        granted_folders: &[String],
        scoped_granted_folders: &[ScopedGrantedFolder],
    ) -> Result<(), String> {
        self.send_command(
            "set_granted_folders",
            serde_json::json!({
                "grantedFolders": granted_folders,
                "scopedGrantedFolders": scoped_granted_folders,
            }),
        )
        .await?;
        Ok(())
    }

    pub async fn sync_workspaces(
        &self,
        workspaces: &[SidecarWorkspacePayload],
        granted_folders: &[String],
        scoped_granted_folders: &[ScopedGrantedFolder],
    ) -> Result<(), String> {
        self.send_command(
            "sync_workspaces",
            serde_json::json!({
                "workspaces": workspaces,
                "grantedFolders": granted_folders,
                "scopedGrantedFolders": scoped_granted_folders,
            }),
        )
        .await?;
        Ok(())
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
        mut on_event: Option<tauri::ipc::Channel<Value>>,
    ) -> Result<Value, String> {
        if let Err(err) = self.inner.ensure_started().await {
            if let Some(ch) = on_event.take() {
                self.inner.dispose_channel(ch);
            }
            return Err(err);
        }
        let generation = self.inner.active_generation.load(Ordering::SeqCst);

        let pending_sub = if method == "thread.subscribe" {
            let Some(thread_id) = params
                .get("threadId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
            else {
                if let Some(ch) = on_event.take() {
                    self.inner.dispose_channel(ch);
                }
                return Err("thread.subscribe requires non-empty threadId".to_string());
            };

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

            {
                let mut pending = self.inner.pending.lock().await;
                for entry in pending.values_mut() {
                    if entry.generation != generation {
                        continue;
                    }
                    if matches!(
                        entry.pending_sub.as_ref(),
                        Some(PendingSubscription::Thread {
                            thread_id: pending_tid,
                            ..
                        }) if pending_tid == &thread_id
                    ) {
                        self.inner.dispose_pending_sub(entry.pending_sub.take());
                    }
                }
            }

            on_event.map(|channel| PendingSubscription::Thread {
                generation,
                thread_id,
                subscription_id,
                channel,
            })
        } else if method == "workspace.subscribe" {
            let Some(workspace_connection_id) = params
                .get("workspaceConnectionId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
            else {
                if let Some(ch) = on_event.take() {
                    self.inner.dispose_channel(ch);
                }
                return Err("workspace.subscribe requires non-empty workspaceConnectionId".to_string());
            };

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

            {
                let mut pending = self.inner.pending.lock().await;
                for entry in pending.values_mut() {
                    if entry.generation != generation {
                        continue;
                    }
                    if matches!(
                        entry.pending_sub.as_ref(),
                        Some(PendingSubscription::Workspace {
                            workspace_connection_id: pending_ws_id,
                            ..
                        }) if pending_ws_id == &workspace_connection_id
                    ) {
                        self.inner.dispose_pending_sub(entry.pending_sub.take());
                    }
                }
            }

            on_event.map(|channel| PendingSubscription::Workspace {
                generation,
                workspace_connection_id,
                subscription_id,
                channel,
            })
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

            {
                let mut map = self.inner.channels.lock().await;
                let remove_keys: Vec<ChannelSubKey> = map
                    .keys()
                    .filter(|k| {
                        if k.generation != generation {
                            return false;
                        }
                        if let Some(ref sid) = sub_id {
                            return &k.subscription_id == sid;
                        }
                        if let Some(ref tid) = thread_id {
                            return &k.thread_id == tid;
                        }
                        false
                    })
                    .cloned()
                    .collect();
                for k in remove_keys {
                    if let Some(ch) = map.remove(&k) {
                        self.inner.dispose_channel(ch);
                    }
                }
            }
            {
                let mut pending = self.inner.pending.lock().await;
                for entry in pending.values_mut() {
                    if entry.generation != generation {
                        continue;
                    }
                    let matches = match entry.pending_sub.as_ref() {
                        Some(PendingSubscription::Thread {
                            subscription_id,
                            thread_id: pending_tid,
                            ..
                        }) => {
                            if let Some(ref sid) = sub_id {
                                subscription_id == sid
                            } else if let Some(ref tid) = thread_id {
                                pending_tid == tid
                            } else {
                                false
                            }
                        }
                        _ => false,
                    };
                    if matches {
                        self.inner.dispose_pending_sub(entry.pending_sub.take());
                    }
                }
            }
            None
        } else if method == "workspace.unsubscribe" {
            let sub_id = params
                .get("subscriptionId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            let workspace_connection_id = params
                .get("workspaceConnectionId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());

            {
                let mut map = self.inner.workspace_channels.lock().await;
                let remove_keys: Vec<WorkspaceChannelSubKey> = map
                    .keys()
                    .filter(|k| {
                        if k.generation != generation {
                            return false;
                        }
                        if let Some(ref sid) = sub_id {
                            return &k.subscription_id == sid;
                        }
                        if let Some(ref wsid) = workspace_connection_id {
                            return &k.workspace_connection_id == wsid;
                        }
                        false
                    })
                    .cloned()
                    .collect();
                for k in remove_keys {
                    if let Some(ch) = map.remove(&k) {
                        self.inner.dispose_channel(ch);
                    }
                }
            }
            {
                let mut pending = self.inner.pending.lock().await;
                for entry in pending.values_mut() {
                    if entry.generation != generation {
                        continue;
                    }
                    let matches = match entry.pending_sub.as_ref() {
                        Some(PendingSubscription::Workspace {
                            subscription_id,
                            workspace_connection_id: pending_ws_id,
                            ..
                        }) => {
                            if let Some(ref sid) = sub_id {
                                subscription_id == sid
                            } else if let Some(ref wsid) = workspace_connection_id {
                                pending_ws_id == wsid
                            } else {
                                false
                            }
                        }
                        _ => false,
                    };
                    if matches {
                        self.inner.dispose_pending_sub(entry.pending_sub.take());
                    }
                }
            }
            None
        } else {
            None
        };

        self.inner
            .write_command_for_generation_with_sub(
                generation,
                method,
                params,
                Duration::from_secs(60),
                pending_sub,
            )
            .await
    }

    pub fn begin_shutdown(&self) {
        self.inner.shutting_down.store(true, Ordering::SeqCst);
        self.inner.shutdown_notify.notify_waiters();
    }

    pub async fn send_command_if_initialized(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let deadline = tokio::time::Instant::now() + timeout;
        let active_gen = {
            let Ok(guard) = tokio::time::timeout_at(deadline, self.inner.process.lock()).await else {
                return Err(format!("Sidecar command '{method}' timed out acquiring process lock"));
            };
            match guard.as_ref() {
                Some(running) if running.initialized => running.generation,
                _ => return Err("Sidecar is not running or not initialized".to_string()),
            }
        };
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(format!("Sidecar command '{method}' timed out"));
        }
        self.inner
            .write_command_for_generation(active_gen, method, params, remaining)
            .await
    }

    pub async fn is_running(&self) -> bool {
        self.inner.process.lock().await.is_some()
    }

    pub async fn shutdown(&self) {
        self.shutdown_with_timeout(SIDECAR_SHUTDOWN_TIMEOUT).await;
    }

    pub async fn shutdown_with_timeout(&self, total_timeout: Duration) {
        self.inner.shutting_down.store(true, Ordering::SeqCst);
        self.inner.shutdown_notify.notify_waiters();
        let active_gen = self.inner.active_generation.load(Ordering::SeqCst);
        let deadline = tokio::time::Instant::now() + total_timeout;

        let mut proc_gen_seen: Option<u64> = None;
        let mut graceful_rpc_ok = false;

        let initial_proc_info =
            match tokio::time::timeout_at(deadline, self.inner.process.lock()).await {
                Ok(guard) => guard.as_ref().map(|r| (r.generation, r.initialized)),
                Err(_) => None,
            };

        if let Some((proc_gen, initialized)) = initial_proc_info {
            proc_gen_seen = Some(proc_gen);
            if initialized {
                // Reserve headroom for SIGKILL/reap + detached web cleanup so a stalled
                // "shutdown" RPC cannot starve forced termination inside `total_timeout`.
                let kill_reserve = (total_timeout / 2).min(Duration::from_millis(500));
                let rpc_budget = deadline
                    .saturating_duration_since(tokio::time::Instant::now())
                    .saturating_sub(kill_reserve)
                    .min(Duration::from_secs(3));
                if !rpc_budget.is_zero() {
                    graceful_rpc_ok = self
                        .inner
                        .write_command_for_generation(
                            proc_gen,
                            "shutdown",
                            serde_json::json!({}),
                            rpc_budget,
                        )
                        .await
                        .is_ok();
                }
            }
        }

        let taken_res = tokio::time::timeout_at(deadline, self.inner.process.lock()).await;
        match taken_res {
            Ok(mut guard) => {
                if let Some(mut running) = guard.take() {
                    drop(guard);
                    proc_gen_seen.get_or_insert(running.generation);
                    if let Ok(mut pid_guard) = self.inner.active_pid.lock()
                        && pid_guard.is_some_and(|(g, _)| g == running.generation)
                    {
                        *pid_guard = None;
                    }
                    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                    let kill_grace = remaining
                        .saturating_sub(Duration::from_millis(150))
                        .min(Duration::from_millis(1200));
                    // Always allow a short wait to reap the SIGKILLed child so it never stays a zombie.
                    let reap_wait = remaining
                        .min(Duration::from_millis(150))
                        .max(Duration::from_millis(100));
                    terminate_process_tree_with_reap(
                        running.pid,
                        &mut running.child,
                        kill_grace,
                        reap_wait,
                    )
                    .await;
                }
            }
            Err(_) => {
                // Process mutex stalled beyond shutdown deadline: force-kill via active_pid fallback.
                if let Ok(mut pid_guard) = self.inner.active_pid.lock()
                    && let Some((_, Some(pid))) = pid_guard.take()
                {
                    send_signal_to_process_group(pid, 9);
                }
            }
        }

        // Coordinate with any in-flight `ensure_started()` holding `startup_lock`: now that any
        // running process has been killed (unblocking ready/initialize waits) and `shutdown_notify`
        // has woken backoff sleeps, wait briefly for `startup_lock` to drain and kill any late child.
        let startup_wait = deadline
            .saturating_duration_since(tokio::time::Instant::now())
            .min(Duration::from_millis(250));
        if !startup_wait.is_zero()
            && tokio::time::timeout(startup_wait, self.inner.startup_lock.lock())
                .await
                .is_ok()
            && let Ok(mut guard) = self.inner.process.try_lock()
            && let Some(mut late_running) = guard.take()
        {
            drop(guard);
            proc_gen_seen.get_or_insert(late_running.generation);
            terminate_process_tree_with_reap(
                late_running.pid,
                &mut late_running.child,
                Duration::ZERO,
                Duration::from_millis(100),
            )
            .await;
        }

        // Check `local_web_process` even if `graceful_rpc_ok` returned true, retaining it until dead.
        let tracked_web = self
            .inner
            .local_web_process
            .lock()
            .ok()
            .and_then(|guard| *guard);
        if let Some(web_target) = tracked_web {
            let web_deadline =
                deadline.max(tokio::time::Instant::now() + Duration::from_millis(200));
            let web_grace = if graceful_rpc_ok {
                Duration::ZERO
            } else {
                deadline
                    .saturating_duration_since(tokio::time::Instant::now())
                    .saturating_sub(Duration::from_millis(150))
                    .min(Duration::from_millis(300))
            };
            let dead = terminate_local_web_target(web_target, web_grace, web_deadline).await;
            if dead
                && let Ok(mut guard) = self.inner.local_web_process.lock()
                && guard.as_ref().is_some_and(|t| t.pid == web_target.pid)
            {
                *guard = None;
            }
        }

        let cleanup_budget = Duration::from_millis(250);
        if let Some(proc_gen) = proc_gen_seen
            && proc_gen != active_gen
        {
            let _ = tokio::time::timeout(cleanup_budget, async {
                self.inner
                    .fail_generation_pending(proc_gen, "Sidecar shut down")
                    .await;
                self.inner.clear_generation_channels(proc_gen).await;
            })
            .await;
        }
        let _ = tokio::time::timeout(cleanup_budget, async {
            self.inner
                .fail_generation_pending(active_gen, "Sidecar shut down")
                .await;
            self.inner.clear_generation_channels(active_gen).await;
        })
        .await;
        self.inner.update_active_turns(0);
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
            scoped_granted_folders: vec![super::ScopedGrantedFolder {
                workspace_connection_id: "ws-1".to_string(),
                member_id: "mem-1".to_string(),
                path: "/tmp".to_string(),
            }],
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

        // Windows env matching is case-insensitive (e.g. `Path`, `SystemDrive`, `APPDATA`).
        assert!(super::is_allowed_sidecar_env_key("Path", true));
        assert!(super::is_allowed_sidecar_env_key("APPDATA", true));
        assert!(super::is_allowed_sidecar_env_key("LocalAppData", true));
        assert!(super::is_allowed_sidecar_env_key("SystemDrive", true));
        assert!(super::is_allowed_sidecar_env_key("windir", true));
        assert!(!super::is_allowed_sidecar_env_key("NODE_OPTIONS", true));
        assert!(!super::is_allowed_sidecar_env_key("Path", false));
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
                shutdown_notify: tokio::sync::Notify::new(),
                degraded: std::sync::atomic::AtomicBool::new(false),
                restart_state: std::sync::Mutex::new(super::RestartState::default()),
                startup_lock: tokio::sync::Mutex::new(()),
                pending: std::sync::Arc::new(tokio::sync::Mutex::new(HashMap::new())),
                channels: std::sync::Arc::new(tokio::sync::Mutex::new(HashMap::new())),
                workspace_channels: std::sync::Arc::new(tokio::sync::Mutex::new(HashMap::new())),
                process: std::sync::Arc::new(tokio::sync::Mutex::new(None)),
                active_pid: std::sync::Mutex::new(None),
                local_web_process: std::sync::Mutex::new(None),
                on_event: std::sync::Arc::new(|_, _| {}),
                ready_timeout: Duration::from_millis(400),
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

    #[cfg(unix)]
    #[tokio::test]
    async fn unauthorized_subscribe_never_delivers_frames_to_channel() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("unauth-subscribe");
        let script = base.join("unauth-sidecar.mjs");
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
  if (msg.method === "thread.subscribe") {
    // Emit pre-auth and post-error frames in the same batch; none may reach the denied channel.
    process.stdout.write(
      JSON.stringify({ type: "event", event: "stream_delta", payload: { threadId: msg.params.threadId, delta: "pre-auth-leak" } }) + "\n" +
      JSON.stringify({ type: "event", event: "thread_event", payload: { threadId: msg.params.threadId, seq: 1, kind: "turn_completed" } }) + "\n" +
      JSON.stringify({ type: "response", id: msg.id, ok: false, code: "PRINCIPAL_MISMATCH", error: "Unauthorized thread" }) + "\n" +
      JSON.stringify({ type: "event", event: "stream_delta", payload: { threadId: msg.params.threadId, delta: "post-deny-leak" } }) + "\n"
    );
    return;
  }
  if (msg.method === "workspace.subscribe") {
    process.stdout.write(
      JSON.stringify({ type: "event", event: "workspace_thread_updated", payload: { workspaceConnectionId: msg.params.workspaceConnectionId, thread: { id: "t-leak" } } }) + "\n" +
      JSON.stringify({ type: "response", id: msg.id, ok: false, code: "WORKSPACE_REVOKED", error: "Unauthorized workspace" }) + "\n" +
      JSON.stringify({ type: "event", event: "workspace_thread_removed", payload: { workspaceConnectionId: msg.params.workspaceConnectionId, threadId: "t-leak" } }) + "\n"
    );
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

        let thread_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let thread_msgs_cb = Arc::clone(&thread_msgs);
        let thread_channel = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                thread_msgs_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let thread_err = sup
            .send_thread_rpc(
                "thread.subscribe",
                serde_json::json!({ "threadId": "thread-denied" }),
                Some(thread_channel),
            )
            .await
            .unwrap_err();
        assert!(thread_err.contains("PRINCIPAL_MISMATCH"));

        let ws_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let ws_msgs_cb = Arc::clone(&ws_msgs);
        let ws_channel = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                ws_msgs_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let ws_err = sup
            .send_thread_rpc(
                "workspace.subscribe",
                serde_json::json!({ "workspaceConnectionId": "ws-denied" }),
                Some(ws_channel),
            )
            .await
            .unwrap_err();
        assert!(ws_err.contains("WORKSPACE_REVOKED"));

        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(
            thread_msgs.lock().unwrap().is_empty(),
            "denied thread channel must receive zero frames: {:?}",
            *thread_msgs.lock().unwrap()
        );
        assert!(
            ws_msgs.lock().unwrap().is_empty(),
            "denied workspace channel must receive zero frames: {:?}",
            *ws_msgs.lock().unwrap()
        );
        assert!(sup.inner.channels.lock().await.is_empty());
        assert!(sup.inner.workspace_channels.lock().await.is_empty());

        sup.shutdown().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn synchronous_promotion_delivers_immediate_stdout_event_and_replaces_stale_channel() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("sync-promotion");
        let script = base.join("sync-promo-sidecar.mjs");
        fs::write(
            &script,
            r#"
import readline from "node:readline";
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, pid: process.pid, capabilities: [] }) + "\n");
let subCount = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { ok: true } }) + "\n");
    return;
  }
  if (msg.method === "thread.subscribe") {
    subCount += 1;
    const confirmedSubId = `confirmed-sub-${subCount}`;
    // Single write containing ok:true response followed immediately by events:
    // proves synchronous promotion occurs before reading the next NDJSON line.
    process.stdout.write(
      JSON.stringify({ type: "response", id: msg.id, ok: true, result: { subscriptionId: confirmedSubId, events: [] } }) + "\n" +
      JSON.stringify({ type: "event", event: "stream_delta", payload: { threadId: msg.params.threadId, delta: `delta-${subCount}` } }) + "\n" +
      JSON.stringify({ type: "event", event: "thread_event", payload: { threadId: msg.params.threadId, seq: subCount, kind: "turn_completed" } }) + "\n"
    );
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

        let ch1_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let ch1_cb = Arc::clone(&ch1_msgs);
        let ch1 = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                ch1_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let res1 = sup
            .send_thread_rpc(
                "thread.subscribe",
                serde_json::json!({ "threadId": "thread-sync-1" }),
                Some(ch1),
            )
            .await
            .unwrap();
        assert_eq!(res1["subscriptionId"], "confirmed-sub-1");

        // Wait briefly for the two immediate stdout events
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && ch1_msgs.lock().unwrap().len() < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        {
            let m1 = ch1_msgs.lock().unwrap().clone();
            assert_eq!(m1.len(), 2, "expected immediate delta+event on ch1, got: {m1:?}");
            assert_eq!(m1[0]["type"], "stream_delta");
            assert_eq!(m1[0]["subscriptionId"], "confirmed-sub-1");
            assert_eq!(m1[0]["payload"]["delta"], "delta-1");
            assert_eq!(m1[1]["type"], "thread_event");
            assert_eq!(m1[1]["subscriptionId"], "confirmed-sub-1");
        }

        // Second subscribe on same thread must replace stale ch1 entry cleanly
        let ch2_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let ch2_cb = Arc::clone(&ch2_msgs);
        let ch2 = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                ch2_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let res2 = sup
            .send_thread_rpc(
                "thread.subscribe",
                serde_json::json!({ "threadId": "thread-sync-1" }),
                Some(ch2),
            )
            .await
            .unwrap();
        assert_eq!(res2["subscriptionId"], "confirmed-sub-2");

        let deadline2 = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline2 && ch2_msgs.lock().unwrap().len() < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        assert_eq!(sup.inner.channels.lock().await.len(), 1);
        assert_eq!(
            ch1_msgs.lock().unwrap().len(),
            2,
            "stale ch1 must not receive events from second subscription"
        );
        let m2 = ch2_msgs.lock().unwrap().clone();
        assert_eq!(m2.len(), 2);
        assert_eq!(m2[0]["subscriptionId"], "confirmed-sub-2");
        assert_eq!(m2[0]["payload"]["delta"], "delta-2");

        sup.shutdown().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn workspace_subscribe_routes_updated_and_removed_and_cleans_up_on_unsubscribe_and_shutdown()
    {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("workspace-channels");
        let script = base.join("ws-sidecar.mjs");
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
  if (msg.method === "workspace.subscribe") {
    const wsId = msg.params.workspaceConnectionId;
    process.stdout.write(
      JSON.stringify({ type: "response", id: msg.id, ok: true, result: { subscriptionId: msg.params.subscriptionId, threads: [] } }) + "\n" +
      JSON.stringify({ type: "event", event: "workspace_thread_updated", payload: { workspaceConnectionId: "other-ws", thread: { id: "ignored-t" } } }) + "\n" +
      JSON.stringify({ type: "event", event: "workspace_thread_updated", payload: { workspaceConnectionId: wsId, thread: { id: "t-1", title: "Alpha" } } }) + "\n" +
      JSON.stringify({ type: "event", event: "workspace_thread_removed", payload: { workspaceConnectionId: wsId, threadId: "t-2" } }) + "\n"
    );
    return;
  }
  if (msg.method === "workspace.unsubscribe") {
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { ok: true } }) + "\n");
    // Must not reach unsubscribed workspace channel
    process.stdout.write(JSON.stringify({
      type: "event",
      event: "workspace_thread_updated",
      payload: { workspaceConnectionId: msg.params.workspaceConnectionId, thread: { id: "after-unsub" } }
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

        let ws1_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let ws1_cb = Arc::clone(&ws1_msgs);
        let ws1_ch = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                ws1_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let sub1 = sup
            .send_thread_rpc(
                "workspace.subscribe",
                serde_json::json!({ "workspaceConnectionId": "ws-alpha" }),
                Some(ws1_ch),
            )
            .await
            .unwrap();
        let sub1_id = sub1["subscriptionId"].as_str().unwrap().to_string();

        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && ws1_msgs.lock().unwrap().len() < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        {
            let msgs = ws1_msgs.lock().unwrap().clone();
            assert_eq!(msgs.len(), 2, "got: {msgs:?}");
            assert!(msgs.iter().all(|m| m["workspaceConnectionId"] == "ws-alpha" && m["subscriptionId"] == sub1_id));
            assert_eq!(msgs[0]["type"], "workspace_thread_updated");
            assert_eq!(msgs[0]["thread"]["id"], "t-1");
            assert_eq!(msgs[1]["type"], "workspace_thread_removed");
            assert_eq!(msgs[1]["threadId"], "t-2");
        }

        // Unsubscribe removes ws-alpha channel cleanly
        sup.send_thread_rpc(
            "workspace.unsubscribe",
            serde_json::json!({ "workspaceConnectionId": "ws-alpha", "subscriptionId": sub1_id }),
            None,
        )
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(ws1_msgs.lock().unwrap().len(), 2);
        assert!(sup.inner.workspace_channels.lock().await.is_empty());

        // Second workspace subscription clears channels on terminal shutdown without JS-eval resets
        let ws2_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let ws2_cb = Arc::clone(&ws2_msgs);
        let ws2_ch = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                ws2_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        sup.send_thread_rpc(
            "workspace.subscribe",
            serde_json::json!({ "workspaceConnectionId": "ws-beta" }),
            Some(ws2_ch),
        )
        .await
        .unwrap();
        assert_eq!(sup.inner.workspace_channels.lock().await.len(), 1);

        sup.shutdown().await;
        assert!(sup.inner.workspace_channels.lock().await.is_empty());
        assert!(
            !ws2_msgs
                .lock()
                .unwrap()
                .iter()
                .any(|m| m["type"] == "subscription_reset"),
            "terminal shutdown must clear channels without sending JS-eval reset frames, got: {:?}",
            *ws2_msgs.lock().unwrap()
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn thread_subscription_revoked_cleans_up_both_thread_and_workspace_channels() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("revoke-both");
        let script = base.join("revoke-both-sidecar.mjs");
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
  if (msg.method === "thread.subscribe" || msg.method === "workspace.subscribe") {
    process.stdout.write(JSON.stringify({
      type: "response",
      id: msg.id,
      ok: true,
      result: { subscriptionId: msg.params.subscriptionId }
    }) + "\n");
    if (msg.method === "workspace.subscribe") {
      process.stdout.write(JSON.stringify({
        type: "event",
        event: "thread_subscription_revoked",
        payload: { threadIds: ["t-rev"], workspaceConnectionId: msg.params.workspaceConnectionId }
      }) + "\n");
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          type: "event",
          event: "stream_delta",
          payload: { threadId: "t-rev", delta: "leaked" }
        }) + "\n");
        process.stdout.write(JSON.stringify({
          type: "event",
          event: "workspace_thread_updated",
          payload: { workspaceConnectionId: msg.params.workspaceConnectionId, thread: { id: "t-rev" } }
        }) + "\n");
      }, 30);
    }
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

        let t_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let t_cb = Arc::clone(&t_msgs);
        let t_ch = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                t_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let w_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let w_cb = Arc::clone(&w_msgs);
        let w_ch = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                w_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        sup.send_thread_rpc(
            "thread.subscribe",
            serde_json::json!({ "threadId": "t-rev" }),
            Some(t_ch),
        )
        .await
        .unwrap();

        sup.send_thread_rpc(
            "workspace.subscribe",
            serde_json::json!({ "workspaceConnectionId": "ws-rev" }),
            Some(w_ch),
        )
        .await
        .unwrap();

        tokio::time::sleep(Duration::from_millis(120)).await;

        assert!(sup.inner.channels.lock().await.is_empty());
        assert!(sup.inner.workspace_channels.lock().await.is_empty());

        let t_list = t_msgs.lock().unwrap().clone();
        assert!(t_list.iter().any(|m| m["type"] == "subscription_reset" && m["reason"] == "principal_revoked" && m["threadId"] == "t-rev"));
        assert!(!t_list.iter().any(|m| m["type"] == "stream_delta"));

        let w_list = w_msgs.lock().unwrap().clone();
        assert!(w_list.iter().any(|m| m["type"] == "subscription_reset" && m["reason"] == "principal_revoked" && m["workspaceConnectionId"] == "ws-rev"));
        assert!(!w_list.iter().any(|m| m["type"] == "workspace_thread_updated"));

        sup.shutdown().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn write_command_cleans_up_pending_rpc_when_process_is_none() {
        let sup = SidecarSupervisor::new(PathBuf::from("/nonexistent/sidecar.mjs"), Arc::new(|_, _| {}));
        let ch = tauri::ipc::Channel::new(|_| Ok(()));
        let err = sup
            .inner
            .write_command_for_generation_with_sub(
                1,
                "thread.subscribe",
                serde_json::json!({ "threadId": "t-none" }),
                Duration::from_secs(1),
                Some(super::PendingSubscription::Thread {
                    generation: 1,
                    thread_id: "t-none".to_string(),
                    subscription_id: "sub-none".to_string(),
                    channel: ch,
                }),
            )
            .await
            .unwrap_err();
        assert_eq!(err, "Sidecar is not running");
        assert!(sup.inner.pending.lock().await.is_empty());
        assert!(sup.inner.channels.lock().await.is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn concurrent_subscribes_prevent_stale_out_of_order_promotion() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("concurrent-sub-race");
        let script = base.join("race-sidecar.mjs");
        fs::write(
            &script,
            r#"
import readline from "node:readline";
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, pid: process.pid, capabilities: [] }) + "\n");
const pendingThreadSubs = [];
const pendingWsSubs = [];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { ok: true } }) + "\n");
    return;
  }
  if (msg.method === "thread.subscribe") {
    pendingThreadSubs.push(msg);
    if (pendingThreadSubs.length === 2) {
      const [first, second] = pendingThreadSubs;
      // Deliberately respond to the NEWER subscribe first, then the OLDER slow subscribe.
      process.stdout.write(
        JSON.stringify({ type: "response", id: second.id, ok: true, result: { subscriptionId: second.params.subscriptionId } }) + "\n" +
        JSON.stringify({ type: "response", id: first.id, ok: true, result: { subscriptionId: first.params.subscriptionId } }) + "\n" +
        JSON.stringify({ type: "event", event: "stream_delta", payload: { threadId: "t-race", delta: "only-for-newer" } }) + "\n"
      );
    }
    return;
  }
  if (msg.method === "workspace.subscribe") {
    pendingWsSubs.push(msg);
    if (pendingWsSubs.length === 2) {
      const [first, second] = pendingWsSubs;
      process.stdout.write(
        JSON.stringify({ type: "response", id: second.id, ok: true, result: { subscriptionId: second.params.subscriptionId } }) + "\n" +
        JSON.stringify({ type: "response", id: first.id, ok: true, result: { subscriptionId: first.params.subscriptionId } }) + "\n" +
        JSON.stringify({ type: "event", event: "workspace_thread_updated", payload: { workspaceConnectionId: "ws-race", thread: { id: "t-ws" } } }) + "\n"
      );
    }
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

        let sup = Arc::new(SidecarSupervisor::new(script, Arc::new(|_, _| {})));

        let t1_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let t1_cb = Arc::clone(&t1_msgs);
        let t1_ch = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                t1_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let t2_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let t2_cb = Arc::clone(&t2_msgs);
        let t2_ch = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                t2_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let sup_a = Arc::clone(&sup);
        let fut1 = tokio::spawn(async move {
            sup_a
                .send_thread_rpc(
                    "thread.subscribe",
                    serde_json::json!({ "threadId": "t-race", "subscriptionId": "sub-old" }),
                    Some(t1_ch),
                )
                .await
        });
        // Ensure first RPC is queued in `pending` before issuing the second concurrent subscribe
        while sup.inner.pending.lock().await.is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let sup_b = Arc::clone(&sup);
        let fut2 = tokio::spawn(async move {
            sup_b
                .send_thread_rpc(
                    "thread.subscribe",
                    serde_json::json!({ "threadId": "t-race", "subscriptionId": "sub-new" }),
                    Some(t2_ch),
                )
                .await
        });

        fut1.await.unwrap().unwrap();
        fut2.await.unwrap().unwrap();
        tokio::time::sleep(Duration::from_millis(60)).await;

        assert!(t1_msgs.lock().unwrap().is_empty(), "stale thread channel must receive zero events: {:?}", *t1_msgs.lock().unwrap());
        let t2_list = t2_msgs.lock().unwrap().clone();
        assert_eq!(t2_list.len(), 1);
        assert_eq!(t2_list[0]["subscriptionId"], "sub-new");
        assert_eq!(t2_list[0]["payload"]["delta"], "only-for-newer");

        let w1_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let w1_cb = Arc::clone(&w1_msgs);
        let w1_ch = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                w1_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let w2_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let w2_cb = Arc::clone(&w2_msgs);
        let w2_ch = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                w2_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let sup_c = Arc::clone(&sup);
        let wfut1 = tokio::spawn(async move {
            sup_c
                .send_thread_rpc(
                    "workspace.subscribe",
                    serde_json::json!({ "workspaceConnectionId": "ws-race", "subscriptionId": "ws-old" }),
                    Some(w1_ch),
                )
                .await
        });
        while sup.inner.pending.lock().await.is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let sup_d = Arc::clone(&sup);
        let wfut2 = tokio::spawn(async move {
            sup_d
                .send_thread_rpc(
                    "workspace.subscribe",
                    serde_json::json!({ "workspaceConnectionId": "ws-race", "subscriptionId": "ws-new" }),
                    Some(w2_ch),
                )
                .await
        });

        wfut1.await.unwrap().unwrap();
        wfut2.await.unwrap().unwrap();
        tokio::time::sleep(Duration::from_millis(60)).await;

        assert!(w1_msgs.lock().unwrap().is_empty(), "stale workspace channel must receive zero events: {:?}", *w1_msgs.lock().unwrap());
        let w2_list = w2_msgs.lock().unwrap().clone();
        assert_eq!(w2_list.len(), 1);
        assert_eq!(w2_list[0]["subscriptionId"], "ws-new");
        assert_eq!(w2_list[0]["thread"]["id"], "t-ws");

        sup.shutdown().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn revoking_pending_subscription_rejects_rpc_and_ignores_later_ok_response() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("revoke-pending-sub");
        let script = base.join("revoke-pending-sidecar.mjs");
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
  if (msg.method === "thread.subscribe") {
    // Emit revocation BEFORE ok:true response to verify pending RPC is immediately rejected
    process.stdout.write(JSON.stringify({
      type: "event",
      event: "thread_subscription_revoked",
      payload: { threadIds: [msg.params.threadId] }
    }) + "\n");
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: "response",
        id: msg.id,
        ok: true,
        result: { subscriptionId: msg.params.subscriptionId, snapshot: { secret: "leaked" } }
      }) + "\n");
      process.stdout.write(JSON.stringify({
        type: "event",
        event: "stream_delta",
        payload: { threadId: msg.params.threadId, delta: "leaked-after-pending-revoke" }
      }) + "\n");
    }, 25);
    return;
  }
  if (msg.method === "workspace.subscribe") {
    process.stdout.write(JSON.stringify({
      type: "event",
      event: "thread_subscription_revoked",
      payload: { workspaceConnectionId: msg.params.workspaceConnectionId }
    }) + "\n");
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: "response",
        id: msg.id,
        ok: true,
        result: { subscriptionId: msg.params.subscriptionId, threads: [{ id: "leaked-ws-thread" }] }
      }) + "\n");
      process.stdout.write(JSON.stringify({
        type: "event",
        event: "workspace_thread_updated",
        payload: { workspaceConnectionId: msg.params.workspaceConnectionId, thread: { id: "leaked-ws-thread" } }
      }) + "\n");
    }, 25);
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

        let t_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let t_cb = Arc::clone(&t_msgs);
        let t_ch = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                t_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let thread_err = sup
            .send_thread_rpc(
                "thread.subscribe",
                serde_json::json!({ "threadId": "t-pending-rev" }),
                Some(t_ch),
            )
            .await
            .unwrap_err();
        assert!(
            thread_err.contains("PRINCIPAL_MISMATCH"),
            "expected PRINCIPAL_MISMATCH error, got: {thread_err}"
        );

        let w_msgs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let w_cb = Arc::clone(&w_msgs);
        let w_ch = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                w_cb.lock().unwrap().push(val);
            }
            Ok(())
        });

        let ws_err = sup
            .send_thread_rpc(
                "workspace.subscribe",
                serde_json::json!({ "workspaceConnectionId": "ws-pending-rev" }),
                Some(w_ch),
            )
            .await
            .unwrap_err();
        assert!(
            ws_err.contains("WORKSPACE_REVOKED"),
            "expected WORKSPACE_REVOKED error, got: {ws_err}"
        );

        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(sup.inner.pending.lock().await.is_empty());
        assert!(sup.inner.channels.lock().await.is_empty());
        assert!(sup.inner.workspace_channels.lock().await.is_empty());
        assert!(
            t_msgs.lock().unwrap().is_empty(),
            "revoked pending thread channel must receive zero frames: {:?}",
            *t_msgs.lock().unwrap()
        );
        assert!(
            w_msgs.lock().unwrap().is_empty(),
            "revoked pending workspace channel must receive zero frames: {:?}",
            *w_msgs.lock().unwrap()
        );

        sup.shutdown().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn delivers_scoped_granted_folders_in_initialize_sync_workspaces_and_set_granted_folders() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("scoped-grants-delivery");
        let script = base.join("scoped-grants-sidecar.mjs");
        let log_file = base.join("seen-grants.json");
        fs::write(
            &script,
            format!(
                r#"
import fs from "node:fs";
import readline from "node:readline";
process.stdout.write(JSON.stringify({{ type: "ready", protocolVersion: 1, pid: process.pid, capabilities: [] }}) + "\n");
const seen = {{ init: null, syncWorkspaces: [], setGrantedFolders: [] }};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    seen.init = {{
      grantedFolders: msg.params.grantedFolders ?? null,
      scopedGrantedFolders: msg.params.scopedGrantedFolders ?? null,
    }};
    fs.writeFileSync({log_path}, JSON.stringify(seen));
    process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
    return;
  }}
  if (msg.method === "sync_workspaces") {{
    seen.syncWorkspaces.push({{
      grantedFolders: msg.params.grantedFolders ?? null,
      scopedGrantedFolders: msg.params.scopedGrantedFolders ?? null,
    }});
    fs.writeFileSync({log_path}, JSON.stringify(seen));
    process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
    return;
  }}
  if (msg.method === "set_granted_folders") {{
    seen.setGrantedFolders.push({{
      grantedFolders: msg.params.grantedFolders ?? null,
      scopedGrantedFolders: msg.params.scopedGrantedFolders ?? null,
    }});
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
        let initial_scoped = vec![super::ScopedGrantedFolder {
            workspace_connection_id: "ws-1".to_string(),
            member_id: "mem-1".to_string(),
            path: "/Users/alice/repo-a".to_string(),
        }];
        let initial_scoped_clone = initial_scoped.clone();
        sup.set_init_context_provider(Arc::new(move || SidecarInitContext {
            app_data_dir: base_for_ctx.clone(),
            data_dir: base_for_ctx.clone(),
            workspaces: vec![SidecarWorkspacePayload {
                id: "ws-1".to_string(),
                name: "Alpha".to_string(),
                base_url: "https://alpha.example.com".to_string(),
                token: "oe_user_tok_1".to_string(),
            }],
            granted_folders: vec!["/Users/alice/legacy".to_string()],
            scoped_granted_folders: initial_scoped_clone.clone(),
            ..Default::default()
        }));

        let updated_scoped = vec![
            super::ScopedGrantedFolder {
                workspace_connection_id: "ws-1".to_string(),
                member_id: "mem-1".to_string(),
                path: "/Users/alice/repo-a".to_string(),
            },
            super::ScopedGrantedFolder {
                workspace_connection_id: "ws-2".to_string(),
                member_id: String::new(),
                path: "/Users/alice/repo-b".to_string(),
            },
        ];
        sup.sync_workspaces(
            &[SidecarWorkspacePayload {
                id: "ws-1".to_string(),
                name: "Alpha".to_string(),
                base_url: "https://alpha.example.com".to_string(),
                token: "oe_user_tok_1".to_string(),
            }],
            &["/Users/alice/legacy".to_string()],
            &updated_scoped,
        )
        .await
        .unwrap();

        sup.set_granted_folders(
            &["/Users/alice/legacy".to_string()],
            &updated_scoped[1..],
        )
        .await
        .unwrap();

        let recorded: Value = serde_json::from_str(&fs::read_to_string(&log_file).unwrap()).unwrap();
        assert_eq!(recorded["init"]["grantedFolders"], serde_json::json!(["/Users/alice/legacy"]));
        assert_eq!(
            recorded["init"]["scopedGrantedFolders"],
            serde_json::json!([{
                "workspaceConnectionId": "ws-1",
                "memberId": "mem-1",
                "path": "/Users/alice/repo-a",
            }])
        );
        assert_eq!(
            recorded["syncWorkspaces"][0]["grantedFolders"],
            serde_json::json!(["/Users/alice/legacy"])
        );
        assert_eq!(
            recorded["syncWorkspaces"][0]["scopedGrantedFolders"],
            serde_json::json!([
                {
                    "workspaceConnectionId": "ws-1",
                    "memberId": "mem-1",
                    "path": "/Users/alice/repo-a",
                },
                {
                    "workspaceConnectionId": "ws-2",
                    "memberId": "",
                    "path": "/Users/alice/repo-b",
                }
            ])
        );
        assert_eq!(
            recorded["setGrantedFolders"][0]["grantedFolders"],
            serde_json::json!(["/Users/alice/legacy"])
        );
        assert_eq!(
            recorded["setGrantedFolders"][0]["scopedGrantedFolders"],
            serde_json::json!([{
                "workspaceConnectionId": "ws-2",
                "memberId": "",
                "path": "/Users/alice/repo-b",
            }])
        );

        sup.shutdown().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_suppresses_callbacks_and_bounds_unresponsive_sidecar() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("shutdown-bounded");
        let script = base.join("unresponsive-sidecar.mjs");
        fs::write(
            &script,
            r#"
import readline from "node:readline";
process.on("SIGTERM", () => {});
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
      event: "active_turns",
      payload: { activeTurnsCount: 2 }
    }) + "\n");
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { items: [] } }) + "\n");
    return;
  }
  // Deliberately ignore "shutdown" and SIGTERM to test bounded SIGKILL fallback.
});
"#,
        )
        .unwrap();

        let events: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let events_cb = Arc::clone(&events);
        let turns_seen: Arc<Mutex<Vec<usize>>> = Arc::new(Mutex::new(Vec::new()));
        let turns_cb = Arc::clone(&turns_seen);

        let sup = SidecarSupervisor::new(
            script,
            Arc::new(move |ev, payload| {
                events_cb.lock().unwrap().push((ev, payload));
            }),
        );
        sup.set_active_turns_callback(Arc::new(move |count| {
            turns_cb.lock().unwrap().push(count);
        }));

        sup.send_thread_rpc("thread.list", serde_json::json!({}), None)
            .await
            .unwrap();
        assert_eq!(sup.active_turns(), 2);
        assert!(turns_seen.lock().unwrap().contains(&2));

        events.lock().unwrap().clear();
        turns_seen.lock().unwrap().clear();

        let started = Instant::now();
        sup.shutdown_with_timeout(Duration::from_millis(150)).await;
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_secs(2),
            "bounded shutdown took too long: {elapsed:?}"
        );
        assert!(!sup.is_running().await);
        assert_eq!(sup.active_turns(), 0);

        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(
            events.lock().unwrap().is_empty(),
            "shutdown must suppress on_event callbacks (e.g., sidecar_status stopped / sidecar_exited), got: {:?}",
            *events.lock().unwrap()
        );
        assert!(
            turns_seen.lock().unwrap().is_empty(),
            "shutdown must suppress active_turns_callback, got: {:?}",
            *turns_seen.lock().unwrap()
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_skips_rpc_when_sidecar_is_uninitialized() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("shutdown-uninit");
        let script = base.join("slow-init-sidecar.mjs");
        let methods_log = base.join("methods.log");
        fs::write(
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
  // Deliberately hang initialize so sidecar stays uninitialized.
}});
"#,
                log_path = serde_json::to_string(&methods_log.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();

        let sup = Arc::new(SidecarSupervisor::new(script, Arc::new(|_, _| {})));
        let sup_bg = Arc::clone(&sup);
        let start_task = tokio::spawn(async move { sup_bg.inner.ensure_started().await });

        let wait_deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < wait_deadline {
            let logged_now = fs::read_to_string(&methods_log).unwrap_or_default();
            if sup.is_running().await && logged_now.lines().any(|line| line == "initialize") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(sup.is_running().await);
        let pre_shutdown_log = fs::read_to_string(&methods_log).unwrap_or_default();
        assert!(
            pre_shutdown_log.lines().any(|line| line == "initialize"),
            "sidecar must have received initialize before shutdown test runs; log: {pre_shutdown_log}"
        );

        let started = Instant::now();
        sup.shutdown_with_timeout(Duration::from_secs(2)).await;
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_secs(2),
            "uninitialized shutdown should skip shutdown RPC and exit quickly, took {elapsed:?}"
        );
        assert!(!sup.is_running().await);
        let init_res = start_task.await.unwrap();
        assert!(init_res.is_err());

        let logged = fs::read_to_string(&methods_log).unwrap_or_default();
        assert!(
            !logged.lines().any(|line| line == "shutdown"),
            "shutdown RPC must be skipped when sidecar is not initialized; logged: {logged}"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_kills_detached_local_web_server_when_sidecar_is_sigkilled() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }

        let base = temp_dir("detached-web-sigkill");
        let script = base.join("detached-web-sidecar.mjs");
        let pids_file = base.join("pids.json");
        fs::write(
            &script,
            format!(
                r#"
import fs from "node:fs";
import readline from "node:readline";
import {{ spawn }} from "node:child_process";

process.on("SIGTERM", () => {{}});
process.stdout.write(JSON.stringify({{ type: "ready", protocolVersion: 1, pid: process.pid, capabilities: [] }}) + "\n");

const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    process.stdout.write(JSON.stringify({{ type: "response", id: msg.id, ok: true, result: {{ ok: true }} }}) + "\n");
    return;
  }}
  if (msg.method === "spawn_detached_web") {{
    const webChild = spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {{}}); setInterval(() => {{}}, 1000);"],
      {{ detached: true, stdio: "ignore" }}
    );
    webChild.unref();
    fs.writeFileSync({pids_path}, JSON.stringify({{ sidecarPid: process.pid, webPid: webChild.pid }}));
    process.stdout.write(JSON.stringify({{
      type: "event",
      event: "local_web_process",
      payload: {{ pid: webChild.pid, pgid: webChild.pid }}
    }}) + "\n");
    process.stdout.write(JSON.stringify({{
      type: "response",
      id: msg.id,
      ok: true,
      result: {{ webPid: webChild.pid }}
    }}) + "\n");
    return;
  }}
  // Ignore "shutdown" RPC so Rust must fall back to SIGKILL for both sidecar and detached web server.
}});
"#,
                pids_path = serde_json::to_string(&pids_file.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();

        let sup = SidecarSupervisor::new(script, Arc::new(|_, _| {}));
        sup.send_command("spawn_detached_web", serde_json::json!({}))
            .await
            .unwrap();

        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && sup.inner.local_web_process.lock().unwrap().is_none() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(sup.inner.local_web_process.lock().unwrap().is_some());

        let pids: Value = serde_json::from_str(&fs::read_to_string(&pids_file).unwrap()).unwrap();
        let sidecar_pid = pids["sidecarPid"].as_u64().unwrap() as u32;
        let web_pid = pids["webPid"].as_u64().unwrap() as u32;
        assert!(super::is_unix_pid_alive(sidecar_pid));
        assert!(super::is_unix_pid_alive(web_pid));

        let started = Instant::now();
        sup.shutdown_with_timeout(Duration::from_millis(500)).await;
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(!sup.is_running().await);
        assert!(
            !super::is_unix_pid_alive(sidecar_pid),
            "sidecar pid {sidecar_pid} must be terminated"
        );
        assert!(
            !super::is_unix_pid_alive(web_pid),
            "detached local web pid {web_pid} must be terminated when sidecar is SIGKILLed"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn send_command_if_initialized_never_spawns_and_begin_shutdown_blocks_ensure_started() {
        let base = temp_dir("if-init-no-spawn");
        let script = base.join("marker-sidecar.mjs");
        let spawned_marker = base.join("spawned.flag");
        fs::write(
            &script,
            format!(
                "import fs from 'node:fs'; fs.writeFileSync({}, '1');",
                serde_json::to_string(&spawned_marker.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();

        let sup = SidecarSupervisor::new(script, Arc::new(|_, _| {}));
        let err = sup
            .send_command_if_initialized(
                "stop_local_workspace",
                serde_json::json!({}),
                Duration::from_millis(200),
            )
            .await
            .unwrap_err();
        assert!(err.contains("not running or not initialized"));
        assert!(!spawned_marker.exists(), "must never spawn sidecar");

        sup.begin_shutdown();
        let start_err = sup.inner.ensure_started().await.unwrap_err();
        assert!(start_err.contains("shutting down"));
        assert!(!spawned_marker.exists(), "begin_shutdown must block ensure_started");

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_invalid_local_web_process_targets_and_verifies_identity() {
        use std::process::{Command, Stdio};

        // pid <= 1, pgid <= 1, and pgid != pid must all be rejected so kill(-1, sig) is impossible.
        assert!(super::parse_local_web_process_target(
            1,
            &serde_json::json!({ "pid": 0, "pgid": 0 })
        )
        .is_none());
        assert!(super::parse_local_web_process_target(
            1,
            &serde_json::json!({ "pid": 1, "pgid": 1 })
        )
        .is_none());
        assert!(super::parse_local_web_process_target(
            1,
            &serde_json::json!({ "pid": 12345, "pgid": 1 })
        )
        .is_none());
        assert!(super::parse_local_web_process_target(
            1,
            &serde_json::json!({ "pid": 12345, "pgid": 99999 })
        )
        .is_none());
        assert!(super::parse_local_web_process_target(
            1,
            &serde_json::json!({ "pid": 12345, "pgid": null })
        )
        .is_none());

        let valid = super::parse_local_web_process_target(
            2,
            &serde_json::json!({ "pid": 12345, "pgid": 12345 }),
        )
        .expect("valid detached target");
        assert_eq!(valid.pid, 12345);
        assert_eq!(valid.pgid, Some(12345));

        // Non-node process (sleep) must fail identity verification even with matching PGID.
        let pid_out = Command::new("/bin/sh")
            .args(["-c", "sleep 30 >/dev/null 2>&1 & echo $!"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .unwrap();
        let sleep_pid: u32 = String::from_utf8_lossy(&pid_out.stdout)
            .trim()
            .parse()
            .unwrap();
        assert!(super::is_unix_pid_alive(sleep_pid));
        assert!(!super::verify_local_web_process_identity(
            sleep_pid,
            Some(sleep_pid)
        ));
        super::signal_local_web_target(
            super::LocalWebProcessTarget {
                generation: 1,
                pid: sleep_pid,
                pgid: Some(sleep_pid),
            },
            9,
        );
        assert!(
            super::is_unix_pid_alive(sleep_pid),
            "signal_local_web_target must refuse to signal non-node process"
        );
        // Clean up sleep_pid directly.
        unsafe {
            let _ = super::kill(sleep_pid as std::ffi::c_int, 9);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminate_local_web_target_bounds_stalled_ps_within_deadline() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::{Command, Stdio};

        let base = temp_dir("stalled-ps");
        let mock_ps = base.join("ps");
        let ps_pid_file = base.join("ps.pid");
        fs::write(
            &mock_ps,
            format!(
                "#!/bin/sh\necho $$ > {}\nexec sleep 30\n",
                ps_pid_file.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&mock_ps, fs::Permissions::from_mode(0o755)).unwrap();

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
        assert!(super::is_unix_pid_alive(sleep_pid));

        let target = super::LocalWebProcessTarget {
            generation: 1,
            pid: sleep_pid,
            pgid: Some(sleep_pid),
        };
        let started = Instant::now();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(150);
        let dead = super::terminate_local_web_target_with_ps(
            target,
            Duration::from_millis(50),
            deadline,
            mock_ps.to_str().unwrap(),
        )
        .await;
        let elapsed = started.elapsed();

        assert!(!dead, "stalled ps verification must fail closed");
        assert!(
            elapsed < Duration::from_secs(1),
            "stalled ps check must abort by deadline, took {elapsed:?}"
        );
        assert!(
            super::is_unix_pid_alive(sleep_pid),
            "target process must not be signalled when ps verification timed out"
        );
        if let Ok(ps_pid_raw) = fs::read_to_string(&ps_pid_file)
            && let Ok(ps_pid) = ps_pid_raw.trim().parse::<u32>()
        {
            assert!(
                !super::is_unix_pid_alive(ps_pid),
                "stalled ps child {ps_pid} must be killed on timeout"
            );
        }

        unsafe {
            let _ = super::kill(sleep_pid as std::ffi::c_int, 9);
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_suppresses_revocation_reset_and_terminally_disposes_channels() {
        use std::process::Stdio;
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio::sync::oneshot;

        struct DropDetector(Arc<AtomicBool>);
        impl Drop for DropDetector {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        fn tracked_channel(
            sent: Arc<Mutex<Vec<Value>>>,
            dropped: Arc<AtomicBool>,
        ) -> tauri::ipc::Channel<Value> {
            let detector = DropDetector(dropped);
            tauri::ipc::Channel::new(move |body| {
                let _keep = &detector;
                if let tauri::ipc::InvokeResponseBody::Json(raw) = body
                    && let Ok(val) = serde_json::from_str::<Value>(&raw)
                {
                    sent.lock().unwrap().push(val);
                }
                Ok(())
            })
        }

        let sup = SidecarSupervisor::new(PathBuf::from("/nonexistent"), Arc::new(|_, _| {}));
        let inner = &sup.inner;
        inner.active_generation.store(1, Ordering::SeqCst);
        inner.shutting_down.store(true, Ordering::SeqCst);

        // 1. Active thread & workspace channels revoked during shutdown must suppress
        //    `subscription_reset` and dispose channels terminally (never run Channel::drop).
        let sent_active = Arc::new(Mutex::new(Vec::new()));
        let dropped_thread = Arc::new(AtomicBool::new(false));
        let dropped_ws = Arc::new(AtomicBool::new(false));
        {
            let mut chs = inner.channels.lock().await;
            chs.insert(
                super::ChannelSubKey {
                    generation: 1,
                    subscription_id: "sub-t1".to_string(),
                    thread_id: "t1".to_string(),
                },
                tracked_channel(Arc::clone(&sent_active), Arc::clone(&dropped_thread)),
            );
        }
        {
            let mut ws_chs = inner.workspace_channels.lock().await;
            ws_chs.insert(
                super::WorkspaceChannelSubKey {
                    generation: 1,
                    subscription_id: "sub-w1".to_string(),
                    workspace_connection_id: "w1".to_string(),
                },
                tracked_channel(Arc::clone(&sent_active), Arc::clone(&dropped_ws)),
            );
        }

        inner
            .revoke_subscriptions(1, &["t1".to_string()], &["w1".to_string()])
            .await;
        assert!(inner.channels.lock().await.is_empty());
        assert!(inner.workspace_channels.lock().await.is_empty());
        assert!(
            sent_active.lock().unwrap().is_empty(),
            "subscription_reset must be suppressed during shutdown, got {:?}",
            *sent_active.lock().unwrap()
        );
        assert!(
            !dropped_thread.load(Ordering::SeqCst),
            "thread channel must be disposed terminally during shutdown"
        );
        assert!(
            !dropped_ws.load(Ordering::SeqCst),
            "workspace channel must be disposed terminally during shutdown"
        );

        // 2. Failed subscription response during shutdown must dispose pending_sub terminally.
        let sent_fail = Arc::new(Mutex::new(Vec::new()));
        let dropped_fail = Arc::new(AtomicBool::new(false));
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = inner.pending.lock().await;
            pending.insert(
                "cmd-fail".to_string(),
                super::PendingRpc {
                    generation: 1,
                    tx,
                    pending_sub: Some(super::PendingSubscription::Thread {
                        generation: 1,
                        thread_id: "t-fail".to_string(),
                        subscription_id: "sub-fail".to_string(),
                        channel: tracked_channel(Arc::clone(&sent_fail), Arc::clone(&dropped_fail)),
                    }),
                },
            );
        }
        let ready_slot = Arc::new(std::sync::Mutex::new(None));
        inner
            .handle_inbound_message(
                1,
                super::InboundMessage::Response {
                    id: "cmd-fail".to_string(),
                    ok: false,
                    result: Value::Null,
                    error: Some("denied".to_string()),
                    code: None,
                },
                &ready_slot,
            )
            .await;
        assert!(rx.await.unwrap().is_err());
        assert!(
            !dropped_fail.load(Ordering::SeqCst),
            "failed pending_sub channel must be disposed terminally during shutdown"
        );

        // 3. Pending command timeout during shutdown must dispose pending_sub terminally.
        let sent_timeout = Arc::new(Mutex::new(Vec::new()));
        let dropped_timeout = Arc::new(AtomicBool::new(false));
        let child = tokio::process::Command::new("/bin/sh")
            .args(["-c", "cat >/dev/null; sleep 5"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut child = child;
        let stdin = child.stdin.take().unwrap();
        let pid = child.id();
        {
            let mut proc_guard = inner.process.lock().await;
            *proc_guard = Some(super::RunningSidecar {
                generation: 1,
                pid,
                stdin,
                child,
                initialized: true,
                #[cfg(windows)]
                job: None,
            });
        }
        let timeout_res = inner
            .write_command_for_generation_with_sub(
                1,
                "thread.subscribe",
                serde_json::json!({ "threadId": "t-timeout" }),
                Duration::from_millis(60),
                Some(super::PendingSubscription::Thread {
                    generation: 1,
                    thread_id: "t-timeout".to_string(),
                    subscription_id: "sub-timeout".to_string(),
                    channel: tracked_channel(
                        Arc::clone(&sent_timeout),
                        Arc::clone(&dropped_timeout),
                    ),
                }),
            )
            .await;
        assert!(timeout_res.is_err());
        assert!(inner.pending.lock().await.is_empty());
        assert!(
            !dropped_timeout.load(Ordering::SeqCst),
            "timed-out pending_sub channel must be disposed terminally during shutdown"
        );

        // 4. Inbound local_web_process: null during shutdown must NOT clear tracked target,
        // and clean up the synthetic PID via RAII guard before SidecarSupervisor drops.
        struct ClearWebTargetGuard<'a>(&'a super::SidecarInner);
        impl Drop for ClearWebTargetGuard<'_> {
            fn drop(&mut self) {
                if let Ok(mut guard) = self.0.local_web_process.lock() {
                    *guard = None;
                }
            }
        }
        let _clear_web_guard = ClearWebTargetGuard(inner);
        {
            let mut guard = inner.local_web_process.lock().unwrap();
            *guard = Some(super::LocalWebProcessTarget {
                generation: 1,
                pid: 42424,
                pgid: Some(42424),
            });
        }
        inner
            .handle_inbound_message(
                1,
                super::InboundMessage::Event {
                    event: "local_web_process".to_string(),
                    payload: serde_json::json!({ "pid": null }),
                },
                &ready_slot,
            )
            .await;
        assert!(
            inner.local_web_process.lock().unwrap().is_some(),
            "local_web_process target must be retained during shutdown when null event arrives"
        );
        drop(_clear_web_guard);

        // 5. Pending lock contention timeout during shutdown must dispose pending_sub terminally.
        let dropped_pending_lock = Arc::new(AtomicBool::new(false));
        let pending_guard = inner.pending.lock().await;
        let lock_timeout_res = inner
            .write_command_for_generation_with_sub(
                1,
                "thread.subscribe",
                serde_json::json!({ "threadId": "t-lock" }),
                Duration::from_millis(40),
                Some(super::PendingSubscription::Thread {
                    generation: 1,
                    thread_id: "t-lock".to_string(),
                    subscription_id: "sub-lock".to_string(),
                    channel: tracked_channel(
                        Arc::clone(&sent_timeout),
                        Arc::clone(&dropped_pending_lock),
                    ),
                }),
            )
            .await;
        drop(pending_guard);
        assert!(lock_timeout_res.is_err());
        assert!(
            !dropped_pending_lock.load(Ordering::SeqCst),
            "pending_sub must be disposed terminally when pending lock acquisition times out during shutdown"
        );

        // 6. Calling send_thread_rpc after begin_shutdown() must dispose on_event terminally.
        let dropped_early = Arc::new(AtomicBool::new(false));
        sup.begin_shutdown();
        let early_err = sup
            .send_thread_rpc(
                "thread.subscribe",
                serde_json::json!({ "threadId": "t-early" }),
                Some(tracked_channel(
                    Arc::clone(&sent_timeout),
                    Arc::clone(&dropped_early),
                )),
            )
            .await
            .unwrap_err();
        assert!(early_err.contains("shutting down"));
        assert!(
            !dropped_early.load(Ordering::SeqCst),
            "on_event channel passed to send_thread_rpc after begin_shutdown must be disposed terminally"
        );

        if let Some(mut running) = inner.process.lock().await.take() {
            let _ = running.child.start_kill();
            let _ = running.child.wait().await;
        }
    }

    #[tokio::test]
    async fn stale_local_web_process_exit_event_does_not_clear_newer_target() {
        use std::sync::atomic::Ordering;

        struct ClearWebTargetGuard<'a>(&'a super::SidecarInner);
        impl Drop for ClearWebTargetGuard<'_> {
            fn drop(&mut self) {
                if let Ok(mut guard) = self.0.local_web_process.lock() {
                    *guard = None;
                }
            }
        }

        let sup = SidecarSupervisor::new(PathBuf::from("/nonexistent"), Arc::new(|_, _| {}));
        let inner = &sup.inner;
        let _clear_web_guard = ClearWebTargetGuard(inner);
        inner.active_generation.store(1, Ordering::SeqCst);
        let ready_slot = Arc::new(std::sync::Mutex::new(None));

        let old_pid = 41111_u32;
        let new_pid = 42222_u32;

        inner
            .handle_inbound_message(
                1,
                super::InboundMessage::Event {
                    event: "local_web_process".to_string(),
                    payload: serde_json::json!({ "pid": new_pid, "pgid": new_pid }),
                },
                &ready_slot,
            )
            .await;
        assert_eq!(
            inner.local_web_process.lock().unwrap().map(|t| t.pid),
            Some(new_pid)
        );

        // Stale exit notification for old_pid must NOT clear the newer target.
        inner
            .handle_inbound_message(
                1,
                super::InboundMessage::Event {
                    event: "local_web_process".to_string(),
                    payload: serde_json::json!({
                        "pid": null,
                        "pgid": null,
                        "exitedPid": old_pid
                    }),
                },
                &ready_slot,
            )
            .await;
        assert_eq!(
            inner.local_web_process.lock().unwrap().map(|t| t.pid),
            Some(new_pid),
            "exitedPid={old_pid} must not clear newer tracked target {new_pid}"
        );

        // Matching exitedPid for new_pid clears it cleanly.
        inner
            .handle_inbound_message(
                1,
                super::InboundMessage::Event {
                    event: "local_web_process".to_string(),
                    payload: serde_json::json!({
                        "pid": null,
                        "pgid": null,
                        "exitedPid": new_pid
                    }),
                },
                &ready_slot,
            )
            .await;
        assert!(inner.local_web_process.lock().unwrap().is_none());
    }
}
