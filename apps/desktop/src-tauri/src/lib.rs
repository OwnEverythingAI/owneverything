mod binary_resolver;
mod ipc_policy;
mod keychain;
mod pg_supervisor;
mod pg_upgrade;
mod sidecar;

use crate::binary_resolver::resolve_pg_binaries;
use crate::ipc_policy::{
    is_allowed_remote_navigation, normalize_local_origin, normalize_paired_origin,
};
use crate::keychain::{
    KeyringTokenStore, SecretString, TokenStore, delete_paired_workspace_token, get_local_secrets,
    get_paired_workspace_token, has_local_secrets, has_paired_workspace_token,
    set_paired_workspace_token, validate_paired_workspace_id,
};
use crate::pg_supervisor::{
    DesktopLifecycleAction, DesktopRunEventKind, LocalModeConfig, PgSupervisor,
    evaluate_run_event_policy, load_local_config, resolve_data_dir,
    resolve_or_initialize_local_secrets, save_local_config,
};
use crate::sidecar::{SidecarSupervisor, SidecarWorkspacePayload};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_notification::NotificationExt;
use url::Url;

const LOCAL_WORKSPACE_WINDOW_LABEL: &str = "workspace-local";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct DesktopConfig {
    workspaces: Vec<PairedWorkspaceRecord>,
    granted_folders: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairedWorkspaceRecord {
    id: String,
    name: String,
    base_url: String,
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairWorkspaceInput {
    pub name: String,
    pub base_url: String,
    pub token: String,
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
    pub mode: String,
    pub initialized: bool,
    pub pg_running: bool,
    pub pg_port: Option<u16>,
    pub local_origin: Option<String>,
    pub mcp_url: Option<String>,
    pub node_running: bool,
    pub has_local_keys: bool,
    pub data_dir: String,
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
}

pub struct AppState {
    config: Mutex<DesktopConfig>,
    sync_states: Mutex<HashMap<String, WorkspaceSyncState>>,
    local_runtime: Mutex<LocalRuntimeState>,
    local_mode_lock: tokio::sync::Mutex<()>,
    token_store: Arc<dyn TokenStore>,
    sidecar: SidecarSupervisor,
    pg_supervisor: PgSupervisor,
    config_path: PathBuf,
    resource_dir: Option<PathBuf>,
    explicit_quit: AtomicBool,
    tray_available: AtomicBool,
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

fn load_config(path: &Path) -> DesktopConfig {
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        Err(_) => DesktopConfig::default(),
    }
}

fn save_config(path: &Path, config: &DesktopConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create desktop config directory: {e}"))?;
    }
    let json = serde_json::to_string_pretty(config)
        .map_err(|e| format!("Failed to serialize desktop config: {e}"))?;
    fs::write(path, json).map_err(|e| format!("Failed to save desktop config: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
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

fn collect_sidecar_payloads(
    config: &DesktopConfig,
    token_store: &dyn TokenStore,
) -> (Vec<SidecarWorkspacePayload>, Vec<String>) {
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
    (workspaces, config.granted_folders.clone())
}

fn build_local_mode_status(state: &AppState) -> LocalModeStatus {
    let pg_snapshot = state.pg_supervisor.snapshot();
    let local_cfg = load_local_config(state.pg_supervisor.data_dir());
    let local_rt = state
        .local_runtime
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    let mode = if local_rt.node_running || pg_snapshot.running {
        "local".to_string()
    } else if local_cfg.mode == "local" {
        "local".to_string()
    } else {
        "paired".to_string()
    };

    LocalModeStatus {
        mode,
        initialized: pg_snapshot.initialized || local_rt.external_database_url.is_some(),
        pg_running: pg_snapshot.running,
        pg_port: pg_snapshot.port,
        local_origin: local_rt.local_origin,
        mcp_url: local_rt.mcp_url,
        node_running: local_rt.node_running,
        has_local_keys: has_local_secrets(state.token_store.as_ref()),
        data_dir: pg_snapshot.data_dir.to_string_lossy().into_owned(),
    }
}

fn is_local_mode_active(state: &AppState) -> bool {
    let pg_running = state.pg_supervisor.snapshot().running;
    let node_running = state
        .local_runtime
        .lock()
        .map(|r| r.node_running)
        .unwrap_or(false);
    pg_running || node_running
}

async fn sync_sidecar(state: &AppState) -> Result<(), String> {
    let (workspaces, granted_folders) = {
        let cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        collect_sidecar_payloads(&cfg, state.token_store.as_ref())
    };
    state
        .sidecar
        .send_command(
            "sync_workspaces",
            serde_json::json!({
                "workspaces": workspaces,
                "grantedFolders": granted_folders,
            }),
        )
        .await?;
    Ok(())
}

async fn stop_local_mode_inner<R: tauri::Runtime>(
    app: Option<&AppHandle<R>>,
    state: &AppState,
) -> Result<(), String> {
    if state.sidecar.is_running().await {
        let _ = state
            .sidecar
            .send_command_with_timeout(
                "stop_local_workspace",
                serde_json::json!({}),
                Duration::from_secs(15),
            )
            .await;
    }

    state.pg_supervisor.stop_pg17()?;

    if let Ok(mut rt) = state.local_runtime.lock() {
        rt.node_running = false;
        rt.local_origin = None;
        rt.mcp_url = None;
        rt.external_database_url = None;
    }

    if let Some(app_handle) = app
        && let Some(win) = app_handle.get_webview_window(LOCAL_WORKSPACE_WINDOW_LABEL)
    {
        let _ = win.close();
    }

    Ok(())
}

async fn shutdown_all_services(state: &AppState) {
    let _ = stop_local_mode_inner::<tauri::Wry>(None, state).await;
    state.sidecar.shutdown().await;
}

#[tauri::command]
fn desktop_list_workspaces(state: State<'_, Arc<AppState>>) -> Result<Vec<WorkspaceSummary>, String> {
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
async fn desktop_pair_workspace(
    state: State<'_, Arc<AppState>>,
    input: PairWorkspaceInput,
) -> Result<WorkspaceSummary, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("Workspace name is required".to_string());
    }
    let token = input.token.trim().to_string();
    if token.is_empty() {
        return Err("Personal AI token is required".to_string());
    }
    let origin = normalize_paired_origin(&input.base_url)?;
    let base_url = origin.as_str().trim_end_matches('/').to_string();

    let summary = {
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

        if let Some(existing) = cfg.workspaces.iter_mut().find(|w| w.id == id) {
            existing.name = name.clone();
            existing.base_url = base_url.clone();
        } else {
            cfg.workspaces.push(PairedWorkspaceRecord {
                id: id.clone(),
                name: name.clone(),
                base_url: base_url.clone(),
            });
        }
        save_config(&state.config_path, &cfg)?;

        WorkspaceSummary {
            id,
            name,
            base_url,
            has_token: true,
            connected: false,
            last_sync_at: None,
            last_error: None,
        }
    };

    sync_sidecar(&state).await?;
    Ok(summary)
}

#[tauri::command]
async fn desktop_unpair_workspace<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    workspace_id: String,
) -> Result<(), String> {
    validate_paired_workspace_id(&workspace_id)?;
    delete_paired_workspace_token(state.token_store.as_ref(), &workspace_id)?;
    {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        cfg.workspaces.retain(|w| w.id != workspace_id);
        save_config(&state.config_path, &cfg)?;
    }
    if let Ok(mut sync) = state.sync_states.lock() {
        sync.remove(&workspace_id);
    }

    let window_label = workspace_window_label(&workspace_id);
    if let Some(win) = app.get_webview_window(&window_label) {
        let _ = win.close();
    }

    sync_sidecar(&state).await?;
    Ok(())
}

#[tauri::command]
async fn desktop_open_workspace_window<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    workspace_id: String,
) -> Result<(), String> {
    validate_paired_workspace_id(&workspace_id)?;
    let ws = {
        let cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        cfg.workspaces
            .iter()
            .find(|w| w.id == workspace_id)
            .cloned()
            .ok_or_else(|| format!("Unknown paired workspace: {workspace_id}"))?
    };

    let paired_origin = normalize_paired_origin(&ws.base_url)?;
    let label = workspace_window_label(&ws.id);

    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.set_focus();
        return Ok(());
    }

    let pinned_origin = paired_origin.clone();
    WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(paired_origin))
        .title(format!("{} — OwnEverything", ws.name))
        .inner_size(1200.0, 820.0)
        .on_navigation(move |target| is_allowed_remote_navigation(&pinned_origin, target))
        .build()
        .map_err(|e| format!("Failed to open workspace window: {e}"))?;

    Ok(())
}

#[tauri::command]
fn desktop_get_local_mode_status(
    state: State<'_, Arc<AppState>>,
) -> Result<LocalModeStatus, String> {
    Ok(build_local_mode_status(&state))
}

#[tauri::command]
async fn desktop_start_local_mode(
    state: State<'_, Arc<AppState>>,
    preferred_port: Option<u16>,
) -> Result<LocalModeStatus, String> {
    let _local_guard = state.local_mode_lock.lock().await;
    let secrets =
        resolve_or_initialize_local_secrets(state.pg_supervisor.data_dir(), state.token_store.as_ref())?;

    let env_db_override = local_database_url_override();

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
            }),
            Duration::from_secs(180),
        )
        .await;

    let result = match sidecar_res {
        Ok(val) => val,
        Err(err) => {
            if started_pg_here {
                let _ = state.pg_supervisor.stop_pg17();
            }
            return Err(err);
        }
    };

    let finalize = (|| -> Result<(), String> {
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
        }
        Ok(())
    })();

    if let Err(err) = finalize {
        if state.sidecar.is_running().await {
            let _ = state
                .sidecar
                .send_command_with_timeout(
                    "stop_local_workspace",
                    serde_json::json!({}),
                    Duration::from_secs(15),
                )
                .await;
        }
        if started_pg_here {
            let _ = state.pg_supervisor.stop_pg17();
        }
        return Err(err);
    }

    Ok(build_local_mode_status(&state))
}

#[tauri::command]
async fn desktop_stop_local_mode<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
) -> Result<LocalModeStatus, String> {
    let _local_guard = state.local_mode_lock.lock().await;
    stop_local_mode_inner(Some(&app), &state).await?;
    Ok(build_local_mode_status(&state))
}

#[tauri::command]
async fn desktop_open_local_workspace_window<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    let origin_str = {
        let rt = state
            .local_runtime
            .lock()
            .map_err(|_| "Local runtime state lock poisoned".to_string())?;
        rt.local_origin
            .clone()
            .ok_or_else(|| "Local workspace is not running; start Local Mode first".to_string())?
    };

    let local_origin = normalize_local_origin(&origin_str)?;

    if let Some(existing) = app.get_webview_window(LOCAL_WORKSPACE_WINDOW_LABEL) {
        let _ = existing.set_focus();
        return Ok(());
    }

    let pinned_origin = local_origin.clone();
    WebviewWindowBuilder::new(
        &app,
        LOCAL_WORKSPACE_WINDOW_LABEL,
        WebviewUrl::External(local_origin),
    )
    .title("Local Workspace — OwnEverything")
    .inner_size(1200.0, 820.0)
    .on_navigation(move |target| is_allowed_remote_navigation(&pinned_origin, target))
    .build()
    .map_err(|e| format!("Failed to open local workspace window: {e}"))?;

    Ok(())
}

#[tauri::command]
async fn desktop_migrate_local_to_cloud<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    input: MigrateLocalToCloudInput,
) -> Result<MigrateLocalToCloudResult, String> {
    let _local_guard = state.local_mode_lock.lock().await;
    let cloud_origin = normalize_paired_origin(&input.cloud_api_url)?;
    let cloud_api_url = cloud_origin.as_str().trim_end_matches('/').to_string();
    let workspace_id = input.workspace_id.trim().to_string();
    validate_paired_workspace_id(&workspace_id)?;
    let cloud_auth_token = input.cloud_auth_token.trim().to_string();
    if cloud_auth_token.is_empty() {
        return Err("Cloud auth token is required".to_string());
    }
    let owner_email = input.owner_email.trim().to_string();
    if owner_email.is_empty() {
        return Err("Owner email is required".to_string());
    }
    if input.owner_password.is_empty() {
        return Err("Owner password is required".to_string());
    }

    let local_secrets = get_local_secrets(state.token_store.as_ref())?.ok_or_else(|| {
        "Local Mode keys are not initialized; initialize Local Mode before migrating".to_string()
    })?;

    let env_db_override = local_database_url_override();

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
        let started = state.pg_supervisor.start_pg17(state.token_store.as_ref())?;
        (
            started.database_url,
            Some(started.bin_dir.to_string_lossy().into_owned()),
        )
    };

    // Sidecar stops the Local Mode Node server during migration; clear Node runtime state now
    // so mid-migration failures never leave stale `nodeRunning: true` in LocalModeStatus.
    if let Ok(mut rt) = state.local_runtime.lock() {
        rt.node_running = false;
        rt.local_origin = None;
        rt.mcp_url = None;
    }
    if let Some(win) = app.get_webview_window(LOCAL_WORKSPACE_WINDOW_LABEL) {
        let _ = win.close();
    }

    let sidecar_res = state
        .sidecar
        .send_command_with_timeout(
            "migrate_local_to_cloud",
            serde_json::json!({
                "cloudApiUrl": cloud_api_url,
                "workspaceId": workspace_id,
                "cloudAuthToken": cloud_auth_token,
                "ownerEmail": owner_email,
                "ownerPassword": input.owner_password,
                "databaseUrl": database_url.expose(),
                "pgBinDir": pg_bin_dir,
                "sourceKeys": {
                    "agentEncryptionKey": local_secrets.agent_encryption_key.expose(),
                    "authSecret": local_secrets.auth_secret.expose(),
                }
            }),
            Duration::from_secs(300),
        )
        .await?;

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
    let personal_token = sidecar_res
        .get("personalToken")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Sidecar migration did not return personalToken".to_string())?;
    let workspace_name = sidecar_res
        .get("workspaceName")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            input
                .workspace_name
                .as_ref()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "Cloud Workspace".to_string());

    let ws_origin = normalize_paired_origin(raw_workspace_url)?;
    let workspace_url = ws_origin.as_str().trim_end_matches('/').to_string();

    set_paired_workspace_token(
        state.token_store.as_ref(),
        &migrated_ws_id,
        &personal_token,
    )?;

    {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        if let Some(existing) = cfg.workspaces.iter_mut().find(|w| w.id == migrated_ws_id) {
            existing.name = workspace_name;
            existing.base_url = workspace_url.clone();
        } else {
            cfg.workspaces.push(PairedWorkspaceRecord {
                id: migrated_ws_id.clone(),
                name: workspace_name,
                base_url: workspace_url.clone(),
            });
        }
        save_config(&state.config_path, &cfg)?;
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

    Ok(MigrateLocalToCloudResult {
        ok: true,
        workspace_id: migrated_ws_id,
        workspace_url,
        organization_id,
    })
}

#[tauri::command]
fn desktop_list_granted_folders(state: State<'_, Arc<AppState>>) -> Result<Vec<String>, String> {
    let cfg = state
        .config
        .lock()
        .map_err(|_| "Desktop config lock poisoned".to_string())?;
    Ok(cfg.granted_folders.clone())
}

#[tauri::command]
async fn desktop_add_granted_folder(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<Vec<String>, String> {
    let canonical = fs::canonicalize(path.trim())
        .map_err(|e| format!("Selected folder does not exist: {e}"))?;
    if !canonical.is_dir() {
        return Err("Selected path must be a directory".to_string());
    }
    let canonical_str = canonical
        .to_str()
        .ok_or_else(|| "Folder path must be valid UTF-8".to_string())?
        .to_string();

    let updated = {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        if !cfg.granted_folders.contains(&canonical_str) {
            cfg.granted_folders.push(canonical_str);
            save_config(&state.config_path, &cfg)?;
        }
        cfg.granted_folders.clone()
    };

    state
        .sidecar
        .send_command(
            "set_granted_folders",
            serde_json::json!({ "grantedFolders": updated }),
        )
        .await?;
    Ok(updated)
}

#[tauri::command]
async fn desktop_remove_granted_folder(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<Vec<String>, String> {
    let updated = {
        let mut cfg = state
            .config
            .lock()
            .map_err(|_| "Desktop config lock poisoned".to_string())?;
        cfg.granted_folders.retain(|f| f != &path);
        save_config(&state.config_path, &cfg)?;
        cfg.granted_folders.clone()
    };

    state
        .sidecar
        .send_command(
            "set_granted_folders",
            serde_json::json!({ "grantedFolders": updated }),
        )
        .await?;
    Ok(updated)
}

#[tauri::command]
async fn desktop_probe_clis(state: State<'_, Arc<AppState>>) -> Result<Value, String> {
    state
        .sidecar
        .send_command("probe_clis", serde_json::json!({}))
        .await
}

#[tauri::command]
async fn desktop_list_approvals(
    state: State<'_, Arc<AppState>>,
    workspace_id: Option<String>,
) -> Result<Value, String> {
    state
        .sidecar
        .send_command(
            "list_approvals",
            serde_json::json!({ "workspaceId": workspace_id }),
        )
        .await
}

#[tauri::command]
async fn desktop_resolve_approval(
    state: State<'_, Arc<AppState>>,
    input: ResolveApprovalInput,
) -> Result<Value, String> {
    if input.decision != "approve" && input.decision != "reject" {
        return Err("Decision must be 'approve' or 'reject'".to_string());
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
async fn desktop_list_automations(
    state: State<'_, Arc<AppState>>,
    workspace_id: Option<String>,
) -> Result<Value, String> {
    state
        .sidecar
        .send_command(
            "list_automations",
            serde_json::json!({ "workspaceId": workspace_id }),
        )
        .await
}

#[tauri::command]
async fn desktop_list_runs(
    state: State<'_, Arc<AppState>>,
    workspace_id: Option<String>,
) -> Result<Value, String> {
    state
        .sidecar
        .send_command(
            "list_runs",
            serde_json::json!({ "workspaceId": workspace_id }),
        )
        .await
}

fn handle_sidecar_event(app: &AppHandle, state: &Arc<AppState>, event: &str, payload: Value) {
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
            let ws_name = payload
                .get("workspaceName")
                .and_then(|v| v.as_str())
                .unwrap_or("Workspace");
            let action = payload
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("approval");
            let step_title = payload.get("stepTitle").and_then(|v| v.as_str());
            let body = if let Some(step) = step_title {
                format!("{step} ({action})")
            } else {
                format!("Pending approval: {action}")
            };
            let _ = app
                .notification()
                .builder()
                .title(format!("Approval needed — {ws_name}"))
                .body(body)
                .show();
            let _ = app.emit_to("main", "desktop://approval-notification", payload);
        }
        "run_update" => {
            let _ = app.emit_to("main", "desktop://run-update", payload);
        }
        "invalidation" => {
            let _ = app.emit_to("main", "desktop://invalidation", payload);
        }
        "migration_progress" => {
            let _ = app.emit_to("main", "desktop://migration-progress", payload);
        }
        _ => {}
    }
}

fn setup_tray_icon(app: &AppHandle, state: Arc<AppState>) -> bool {
    let Ok(open_item) = MenuItemBuilder::with_id("open_cockpit", "Open Cockpit").build(app) else {
        return false;
    };
    let Ok(quit_item) = MenuItemBuilder::with_id("quit", "Quit OwnEverything Desktop").build(app)
    else {
        return false;
    };
    let Ok(menu) = MenuBuilder::new(app)
        .items(&[&open_item, &quit_item])
        .build()
    else {
        return false;
    };

    let mut builder = TrayIconBuilder::with_id("oe-desktop-tray")
        .tooltip("OwnEverything Desktop")
        .menu(&menu)
        .on_menu_event(move |app_handle, event| match event.id().as_ref() {
            "open_cockpit" => {
                if let Some(win) = app_handle.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
            }
            "quit" => {
                state.explicit_quit.store(true, Ordering::SeqCst);
                app_handle.exit(0);
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app).is_ok()
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let app_handle = app.handle().clone();
            let config_dir = app
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("owneverything-desktop"));
            let config_path = config_dir.join("paired-desktop.json");
            let initial_config = load_config(&config_path);
            let resource_dir = app.path().resource_dir().ok();
            let sidecar_script = SidecarSupervisor::resolve_script_path(resource_dir.as_deref());
            let data_dir = resolve_data_dir();

            let state_slot: Arc<Mutex<Option<Arc<AppState>>>> = Arc::new(Mutex::new(None));
            let state_slot_cb = Arc::clone(&state_slot);
            let app_handle_cb = app_handle.clone();

            let sidecar = SidecarSupervisor::new(
                sidecar_script,
                Arc::new(move |event, payload| {
                    if let Ok(guard) = state_slot_cb.lock()
                        && let Some(ref st) = *guard
                    {
                        handle_sidecar_event(&app_handle_cb, st, &event, payload);
                    }
                }),
            );

            let state = Arc::new(AppState {
                config: Mutex::new(initial_config),
                sync_states: Mutex::new(HashMap::new()),
                local_runtime: Mutex::new(LocalRuntimeState::default()),
                local_mode_lock: tokio::sync::Mutex::new(()),
                token_store: Arc::new(KeyringTokenStore),
                sidecar,
                pg_supervisor: PgSupervisor::new(data_dir, resource_dir.clone()),
                config_path,
                resource_dir,
                explicit_quit: AtomicBool::new(false),
                tray_available: AtomicBool::new(false),
            });
            *state_slot.lock().expect("state slot") = Some(Arc::clone(&state));
            app.manage(Arc::clone(&state));

            let tray_ok = setup_tray_icon(&app_handle, Arc::clone(&state));
            state.tray_available.store(tray_ok, Ordering::SeqCst);

            let boot_state = Arc::clone(&state);
            tauri::async_runtime::spawn(async move {
                let has_workspaces = boot_state
                    .config
                    .lock()
                    .map(|c| !c.workspaces.is_empty())
                    .unwrap_or(false);
                if has_workspaces {
                    let _ = sync_sidecar(&boot_state).await;
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main"
                && let tauri::WindowEvent::CloseRequested { api, .. } = event
                && let Some(state) = window.app_handle().try_state::<Arc<AppState>>()
            {
                let explicit_quit = state.explicit_quit.load(Ordering::SeqCst);
                let tray_available = state.tray_available.load(Ordering::SeqCst);
                if is_local_mode_active(&state) && !explicit_quit && tray_available {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            desktop_list_workspaces,
            desktop_pair_workspace,
            desktop_unpair_workspace,
            desktop_open_workspace_window,
            desktop_get_local_mode_status,
            desktop_start_local_mode,
            desktop_stop_local_mode,
            desktop_open_local_workspace_window,
            desktop_migrate_local_to_cloud,
            desktop_list_granted_folders,
            desktop_add_granted_folder,
            desktop_remove_granted_folder,
            desktop_probe_clis,
            desktop_list_approvals,
            desktop_resolve_approval,
            desktop_list_automations,
            desktop_list_runs,
        ])
        .build(tauri::generate_context!())
        .expect("error while building OwnEverything Desktop");

    app.run(|app_handle, event| {
        let Some(state) = app_handle.try_state::<Arc<AppState>>() else {
            return;
        };
        let local_active = is_local_mode_active(&state);
        let explicit_quit = state.explicit_quit.load(Ordering::SeqCst);
        let tray_available = state.tray_available.load(Ordering::SeqCst);

        match event {
            RunEvent::ExitRequested { api, .. } => {
                if evaluate_run_event_policy(
                    DesktopRunEventKind::ExitRequested,
                    local_active,
                    explicit_quit,
                    tray_available,
                ) == DesktopLifecycleAction::HideMainWindowAndKeepLocalAlive
                {
                    api.prevent_exit();
                    if let Some(win) = app_handle.get_webview_window("main") {
                        let _ = win.hide();
                    }
                }
            }
            RunEvent::Exit => {
                if evaluate_run_event_policy(
                    DesktopRunEventKind::Exit,
                    local_active,
                    explicit_quit,
                    tray_available,
                ) == DesktopLifecycleAction::ShutdownLocalAndSidecar
                {
                    let st = Arc::clone(&state);
                    tauri::async_runtime::block_on(shutdown_all_services(&st));
                }
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        AppState, DesktopConfig, LocalRuntimeState, MigrateLocalToCloudInput,
        MigrateLocalToCloudResult, PairedWorkspaceRecord, build_local_mode_status,
        build_workspace_summaries, collect_sidecar_payloads,
    };
    use crate::keychain::{
        ensure_local_secrets, set_paired_workspace_token, test_support::InMemoryTokenStore,
    };
    use crate::pg_supervisor::PgSupervisor;
    use crate::sidecar::SidecarSupervisor;
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;
    use std::sync::{Arc, Mutex};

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
                },
                PairedWorkspaceRecord {
                    id: "ws-b".to_string(),
                    name: "Beta".to_string(),
                    base_url: "https://beta.example.com".to_string(),
                },
            ],
            granted_folders: vec!["/tmp".to_string()],
        };

        let summaries = build_workspace_summaries(&cfg, &HashMap::new(), &store);
        let serialized = serde_json::to_string(&summaries).unwrap();
        assert!(!serialized.contains("oe_user_super_secret_token"));
        assert!(summaries[0].has_token);
        assert!(!summaries[1].has_token);

        let (sidecar_ws, _) = collect_sidecar_payloads(&cfg, &store);
        assert_eq!(sidecar_ws.len(), 1);
        assert_eq!(sidecar_ws[0].token, "oe_user_super_secret_token");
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
            }),
            local_mode_lock: tokio::sync::Mutex::new(()),
            token_store: store,
            sidecar: SidecarSupervisor::new(PathBuf::from("sidecar/index.ts"), Arc::new(|_, _| {})),
            pg_supervisor: PgSupervisor::new(temp_data, None),
            config_path: PathBuf::from("paired-desktop.json"),
            resource_dir: None,
            explicit_quit: AtomicBool::new(false),
            tray_available: AtomicBool::new(true),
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
            workspace_id: "ws_123".to_string(),
            workspace_url: "https://ws-123.example.com".to_string(),
            organization_id: "org_123".to_string(),
        };
        let res_json = serde_json::to_string(&res).unwrap();
        assert!(!res_json.contains("personalToken"));
    }

    #[test]
    fn mock_tauri_builder_registers_all_desktop_commands() {
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![
                super::desktop_list_workspaces,
                super::desktop_pair_workspace,
                super::desktop_unpair_workspace,
                super::desktop_open_workspace_window,
                super::desktop_get_local_mode_status,
                super::desktop_start_local_mode,
                super::desktop_stop_local_mode,
                super::desktop_open_local_workspace_window,
                super::desktop_migrate_local_to_cloud,
                super::desktop_list_granted_folders,
                super::desktop_add_granted_folder,
                super::desktop_remove_granted_folder,
                super::desktop_probe_clis,
                super::desktop_list_approvals,
                super::desktop_resolve_approval,
                super::desktop_list_automations,
                super::desktop_list_runs,
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock tauri app builds cleanly");
        drop(app);
    }
}
