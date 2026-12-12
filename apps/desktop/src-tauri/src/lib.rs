mod ipc_policy;
mod keychain;
mod sidecar;

use crate::ipc_policy::{is_allowed_remote_navigation, normalize_paired_origin};
use crate::keychain::{KeyringTokenStore, TokenStore};
use crate::sidecar::{SidecarSupervisor, SidecarWorkspacePayload};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_notification::NotificationExt;
use url::Url;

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

pub struct AppState {
    config: Mutex<DesktopConfig>,
    sync_states: Mutex<HashMap<String, WorkspaceSyncState>>,
    token_store: Arc<dyn TokenStore>,
    sidecar: SidecarSupervisor,
    config_path: PathBuf,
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
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
        .collect();
    format!("workspace-{sanitized_id}")
}

fn slugify_workspace_id(name: &str, origin: &Url) -> String {
    let host = origin.host_str().unwrap_or("workspace");
    let port = origin
        .port()
        .map(|p| format!("-{p}"))
        .unwrap_or_default();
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
                has_token: token_store.has_token(&ws.id),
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
        if let Ok(Some(token)) = token_store.get_token(&ws.id)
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

        state.token_store.set_token(&id, &token)?;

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
    state.token_store.delete_token(&workspace_id)?;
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
        _ => {}
    }
}

pub fn run() {
    tauri::Builder::default()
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
                token_store: Arc::new(KeyringTokenStore),
                sidecar,
                config_path,
            });
            *state_slot.lock().expect("state slot") = Some(Arc::clone(&state));
            app.manage(Arc::clone(&state));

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
                && matches!(event, tauri::WindowEvent::Destroyed)
                && let Some(state) = window.app_handle().try_state::<Arc<AppState>>()
            {
                let st = Arc::clone(&state);
                tauri::async_runtime::spawn(async move {
                    st.sidecar.shutdown().await;
                });
            }
        })
        .invoke_handler(tauri::generate_handler![
            desktop_list_workspaces,
            desktop_pair_workspace,
            desktop_unpair_workspace,
            desktop_open_workspace_window,
            desktop_list_granted_folders,
            desktop_add_granted_folder,
            desktop_remove_granted_folder,
            desktop_probe_clis,
            desktop_list_approvals,
            desktop_resolve_approval,
            desktop_list_automations,
            desktop_list_runs,
        ])
        .run(tauri::generate_context!())
        .expect("error while running OwnEverything Desktop");
}

#[cfg(test)]
mod tests {
    use super::{
        DesktopConfig, PairedWorkspaceRecord, build_workspace_summaries, collect_sidecar_payloads,
    };
    use crate::keychain::{TokenStore, test_support::InMemoryTokenStore};
    use std::collections::HashMap;

    #[test]
    fn workspace_summary_never_exposes_raw_keychain_token() {
        let store = InMemoryTokenStore::default();
        store.set_token("ws-a", "oe_user_super_secret_token").unwrap();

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
    fn mock_tauri_builder_registers_all_desktop_commands() {
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![
                super::desktop_list_workspaces,
                super::desktop_pair_workspace,
                super::desktop_unpair_workspace,
                super::desktop_open_workspace_window,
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
