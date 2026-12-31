use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use url::Url;

pub const REGISTERED_COMMANDS: &[&str] = &[
    "desktop_list_workspaces",
    "desktop_pair_workspace",
    "desktop_unpair_workspace",
    "desktop_open_workspace_window",
    "desktop_set_inline_workspace_view",
    "desktop_reload_inline_workspace_view",
    "desktop_start_oauth_pairing",
    "desktop_cancel_oauth_pairing",
    "desktop_get_local_mode_status",
    "desktop_start_local_mode",
    "desktop_stop_local_mode",
    "desktop_open_local_workspace_window",
    "desktop_migrate_local_to_cloud",
    "desktop_list_granted_folders",
    "desktop_list_scoped_granted_folders",
    "desktop_add_granted_folder",
    "desktop_prepare_clone_folder",
    "desktop_remove_granted_folder",
    "desktop_probe_clis",
    "desktop_list_approvals",
    "desktop_resolve_approval",
    "desktop_list_automations",
    "desktop_list_runs",
    "desktop_set_provider_overrides",
    "desktop_open_external_url",
    "desktop_thread_rpc",
    "desktop_get_notification_prefs",
    "desktop_set_notification_prefs",
    "desktop_set_attention_badge",
    "desktop_list_byok_credentials",
    "desktop_set_byok_credential",
    "desktop_delete_byok_credential",
    "desktop_import_legacy_keychain_secrets",
    "desktop_reset_secret_storage_recovery",
    "desktop_check_for_update",
    "desktop_install_update",
];

pub const ALLOWED_THREAD_RPC_METHODS: &[&str] = &[
    "thread.list",
    "thread.create",
    "thread.createAndSend",
    "thread.get",
    "thread.search",
    "thread.sendTurn",
    "thread.interrupt",
    "thread.enqueueFollowUp",
    "thread.editQueuedInput",
    "thread.reorderQueuedInput",
    "thread.cancelQueuedInput",
    "thread.resolveInteraction",
    "thread.queued.edit",
    "thread.queued.reorder",
    "thread.queued.cancel",
    "thread.interaction.resolve",
    "thread.archive",
    "thread.setDraft",
    "thread.markRead",
    "thread.setViewState",
    "thread.updateEnvironment",
    "thread.attachment.save",
    "thread.attachment.delete",
    "thread.gitStatus",
    "thread.gitDiff",
    "thread.gitStage",
    "thread.gitUnstage",
    "thread.gitRevertFile",
    "thread.worktree.inspect",
    "thread.worktree.remove",
    "thread.subscribe",
    "thread.unsubscribe",
    "thread.getEvents",
    "thread.getMessages",
    "thread.getMessageBlob",
    "workspace.subscribe",
    "workspace.unsubscribe",
    "draft.get",
    "draft.set",
    "draft.attachment.save",
    "draft.attachment.delete",
    "defaults.get",
    "defaults.set",
    "git.inspectRepo",
    "provider.list",
    "provider.listModels",
    "provider.probe",
    "provider.usage",
    "connection.list",
    "connection.refresh",
    "workspace.enabledApps",
    "deviceGrant.list",
    "deviceGrant.grant",
    "deviceGrant.revoke",
    "deviceGrant.evaluate",
    "automation.trigger",
    "automation.pause",
    "automation.resume",
    "automation.runs",
    "sidecar.retry",
    "repo.list",
    "env.list",
    "env.create",
    "env.update",
    "env.archive",
    "env.projectDefault.list",
    "env.projectDefault.set",
    "env.projectDefaultDismissal.list",
    "env.projectDefaultDismissal.set",
    "repo.registerLocal",
    "repo.update",
    "repo.removeCheckout",
    "repo.ghProbe",
    "repo.ghList",
    "repo.ghClone",
    "thread.spawnChild",
    "thread.spawnBatch",
    "thread.setLead",
    "thread.setResolution",
    "thread.listChildren",
    "thread.attachRecord",
    "thread.retargetQueuedInput",
    "github.status",
    "github.discover",
    "github.connectStart",
    "github.selectRepos",
    "github.setSync",
    "github.disconnect",
    "github.syncThreadPr",
];

pub fn validate_thread_rpc_method(method: &str) -> Result<&str, String> {
    let trimmed = method.trim();
    if ALLOWED_THREAD_RPC_METHODS.contains(&trimmed) {
        Ok(trimmed)
    } else {
        Err(format!(
            "Thread RPC method '{trimmed}' is not in the allowed sidecar method list"
        ))
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn is_allowed_thread_rpc_method(method: &str) -> bool {
    validate_thread_rpc_method(method).is_ok()
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRouteTarget {
    pub module: String,
    #[serde(default)]
    pub record_type: Option<String>,
    #[serde(default)]
    pub record_id: Option<String>,
}

fn is_valid_route_segment(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 80
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn is_valid_record_id(record_id: &str) -> bool {
    let char_count = record_id.chars().count();
    (1..=200).contains(&char_count)
        && record_id != "."
        && record_id != ".."
        && !record_id.contains("..")
        && !record_id
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
}

pub fn build_workspace_target_url(
    origin: &Url,
    route: Option<&WorkspaceRouteTarget>,
) -> Result<Url, String> {
    let Some(target_route) = route else {
        return Ok(origin.clone());
    };

    if !is_valid_route_segment(&target_route.module) {
        return Err(format!(
            "Invalid workspace route module '{}'",
            target_route.module
        ));
    }

    let normalized_module = if target_route.module == "docs" {
        "documents"
    } else {
        target_route.module.as_str()
    };

    let mut target = origin.clone();
    target.set_query(None);
    target.set_fragment(None);

    match (
        target_route.record_type.as_deref(),
        target_route.record_id.as_deref(),
    ) {
        (None, None) => {
            if normalized_module == "home" {
                target.set_path("/");
            } else {
                let mut segments = target
                    .path_segments_mut()
                    .map_err(|_| "Workspace origin cannot carry path segments".to_string())?;
                segments.clear();
                segments.push(normalized_module);
            }
        }
        (Some(record_type), Some(record_id)) => {
            if !is_valid_route_segment(record_type) {
                return Err(format!("Invalid workspace route recordType '{record_type}'"));
            }
            if !is_valid_record_id(record_id) {
                return Err("Invalid workspace route recordId".to_string());
            }
            {
                let mut segments = target
                    .path_segments_mut()
                    .map_err(|_| "Workspace origin cannot carry path segments".to_string())?;
                segments.clear();
                segments.push(normalized_module);
            }
            if normalized_module == "documents" && record_type == "document" {
                target
                    .query_pairs_mut()
                    .append_pair("documentId", record_id);
            } else if normalized_module == "approvals" && record_type == "approval" {
                target.query_pairs_mut().append_pair("id", record_id);
            } else if normalized_module == "approvals" && record_type == "view" {
                if !is_valid_route_segment(record_id) {
                    return Err(format!("Invalid approvals route view '{record_id}'"));
                }
                target.query_pairs_mut().append_pair("view", record_id);
            } else {
                target
                    .query_pairs_mut()
                    .append_pair("recordModule", normalized_module)
                    .append_pair("recordType", record_type)
                    .append_pair("recordId", record_id);
            }
        }
        (Some(_), None) | (None, Some(_)) => {
            return Err(
                "Workspace route target must provide both recordType and recordId when targeting a record"
                    .to_string(),
            );
        }
    }

    if !is_allowed_remote_navigation(origin, &target) {
        return Err("Constructed workspace target URL escaped paired origin".to_string());
    }

    Ok(target)
}

/// Constructs a same-origin Desktop WebView session handoff URL carrying the
/// single-use handoff token strictly in the URL fragment (`#token=...&next=...`),
/// never in query parameters.
pub fn build_desktop_handoff_url(
    paired_origin: &Url,
    exchange_url: &str,
    handoff_token: &str,
    target_url: &Url,
) -> Result<Url, String> {
    let trimmed_token = handoff_token.trim();
    if trimmed_token.is_empty() || trimmed_token.len() > 4096 {
        return Err("Invalid desktop handoff token".to_string());
    }
    let mut parsed_exchange = Url::parse(exchange_url.trim())
        .map_err(|_| "Invalid desktop handoff exchangeUrl".to_string())?;
    if !is_allowed_remote_navigation(paired_origin, &parsed_exchange)
        || parsed_exchange.path() != "/api/auth/desktop/handoff"
    {
        return Err(
            "Desktop handoff exchangeUrl must match the paired workspace origin and handoff path"
                .to_string(),
        );
    }
    if !is_allowed_remote_navigation(paired_origin, target_url) {
        return Err("Desktop handoff target URL escaped paired origin".to_string());
    }
    let mut next_path = target_url.path().to_string();
    if next_path.is_empty() || !next_path.starts_with('/') {
        next_path = "/".to_string();
    }
    if let Some(query) = target_url.query()
        && !query.is_empty()
    {
        next_path.push('?');
        next_path.push_str(query);
    }
    let mut fragment_builder = url::form_urlencoded::Serializer::new(String::new());
    fragment_builder.append_pair("token", trimmed_token);
    fragment_builder.append_pair("next", &next_path);
    let fragment = fragment_builder.finish();

    parsed_exchange.set_query(None);
    parsed_exchange.set_fragment(Some(&fragment));
    Ok(parsed_exchange)
}

pub fn validate_main_cockpit_caller(
    label: &str,
    url: &Url,
    is_debug: bool,
) -> Result<(), String> {
    if label != "main" {
        return Err(format!(
            "Privileged desktop IPC rejected for non-main WebView '{label}'"
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Privileged desktop IPC rejected for URL with credentials".to_string());
    }
    let trusted_release = (url.scheme() == "tauri"
        && url.host_str() == Some("localhost")
        && url.port().is_none())
        || (url.scheme() == "https"
            && url.host_str() == Some("tauri.localhost")
            && url.port().is_none());
    let trusted_debug = is_debug
        && url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(1420);

    if !trusted_release && !trusted_debug {
        return Err(format!(
            "Privileged desktop IPC rejected for untrusted origin '{}'",
            url.origin().ascii_serialization()
        ));
    }
    Ok(())
}

pub fn assert_main_cockpit_caller<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
) -> Result<(), String> {
    let url = webview
        .url()
        .map_err(|e| format!("Failed to inspect invoking WebView URL: {e}"))?;
    validate_main_cockpit_caller(webview.label(), &url, cfg!(debug_assertions))
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineWebviewBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

pub fn validate_inline_bounds(bounds: &InlineWebviewBounds) -> Result<(), String> {
    if !bounds.x.is_finite()
        || !bounds.y.is_finite()
        || !bounds.width.is_finite()
        || !bounds.height.is_finite()
    {
        return Err("Inline WebView bounds must be finite numbers".to_string());
    }
    if bounds.x < 0.0 || bounds.y < 0.0 {
        return Err("Inline WebView bounds x and y must be >= 0".to_string());
    }
    if bounds.width < 1.0 || bounds.height < 1.0 {
        return Err("Inline WebView bounds width and height must be >= 1".to_string());
    }
    Ok(())
}

pub fn validate_external_https_url(raw_url: &str) -> Result<Url, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("External URL is required".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid external URL: {e}"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("External URL must not contain embedded credentials".to_string());
    }
    if parsed.scheme() != "https" {
        return Err("External URL must use https://".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("External URL must include a hostname".to_string());
    }
    Ok(parsed)
}

fn is_loopback_host(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
}

/// Validates and normalizes a paired workspace origin URL.
/// Allows `https://...` everywhere, and `http://localhost` / `http://127.0.0.1`
/// strictly for explicit local development pairing.
pub fn normalize_paired_origin(raw_url: &str) -> Result<Url, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("Workspace URL is required".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid workspace URL: {e}"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Workspace URL must not contain embedded credentials".to_string());
    }
    let scheme = parsed.scheme();
    if scheme != "https" && !(scheme == "http" && is_loopback_host(&parsed)) {
        return Err(
            "Workspace URL must use https:// (or http://localhost for local development)"
                .to_string(),
        );
    }
    if parsed.host_str().is_none() {
        return Err("Workspace URL must include a hostname".to_string());
    }
    let mut origin = parsed.clone();
    origin.set_path("");
    origin.set_query(None);
    origin.set_fragment(None);
    Ok(origin)
}

/// Validates and normalizes a local workspace origin URL (`http://127.0.0.1:<port>`).
pub fn normalize_local_origin(raw_url: &str) -> Result<Url, String> {
    let origin = normalize_paired_origin(raw_url)?;
    if origin.scheme() != "http"
        || origin.host_str() != Some("127.0.0.1")
        || origin.port().is_none()
    {
        return Err("Local workspace origin must be http://127.0.0.1:<port>".to_string());
    }
    Ok(origin)
}

/// Strict `on_navigation` check for `"workspace-*"` remote & local WebViews:
/// pins navigation to the paired workspace's exact `scheme + host + effective port`.
/// Blocks `tauri://`, `file://`, `javascript:`, `data:`, scheme downgrades,
/// port mismatches, and third-party origins.
pub fn is_allowed_remote_navigation(paired_origin: &Url, target: &Url) -> bool {
    if !target.username().is_empty() || target.password().is_some() {
        return false;
    }
    let target_scheme = target.scheme();
    if target_scheme != "https" && !(target_scheme == "http" && is_loopback_host(paired_origin)) {
        return false;
    }
    if paired_origin.scheme() != target_scheme {
        return false;
    }
    if paired_origin.host() != target.host() || paired_origin.host().is_none() {
        return false;
    }
    paired_origin.port_or_known_default() == target.port_or_known_default()
}

pub const DEFAULT_CONSOLE_ORIGIN: &str = "https://cloud.owneverything.ai";
pub const DESKTOP_START_THREAD_SCHEME: &str = "oe-desktop";
pub const DESKTOP_START_THREAD_HOST: &str = "start-thread";
pub const DESKTOP_START_THREAD_MAX_PROMPT_CHARS: usize = 4000;
pub const DESKTOP_START_THREAD_MAX_TITLE_CHARS: usize = 160;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartThreadDraftRequest {
    pub prompt: String,
    pub title: Option<String>,
}

fn sanitize_desktop_thread_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|ch| !ch.is_control() || *ch == '\n' || *ch == '\t')
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

/// Parses an inline workspace WebView `oe-desktop://start-thread?prompt=...&title=...`
/// handoff URL without granting the child WebView any Tauri IPC capabilities.
/// The navigation itself is always cancelled (`false`) so the embedded page never unloads.
pub fn parse_desktop_start_thread_url(target: &Url) -> Option<StartThreadDraftRequest> {
    if target.scheme() != DESKTOP_START_THREAD_SCHEME
        || target.host_str() != Some(DESKTOP_START_THREAD_HOST)
        || !target.username().is_empty()
        || target.password().is_some()
        || target.port().is_some()
        || !matches!(target.path(), "" | "/")
    {
        return None;
    }

    let mut prompt = String::new();
    let mut title: Option<String> = None;
    for (key, value) in target.query_pairs() {
        match key.as_ref() {
            "prompt" => {
                prompt = sanitize_desktop_thread_text(&value, DESKTOP_START_THREAD_MAX_PROMPT_CHARS);
            }
            "title" => {
                let cleaned =
                    sanitize_desktop_thread_text(&value, DESKTOP_START_THREAD_MAX_TITLE_CHARS);
                if !cleaned.is_empty() {
                    title = Some(cleaned);
                }
            }
            _ => {}
        }
    }

    Some(StartThreadDraftRequest { prompt, title })
}

const FEDERATED_IDP_HTTPS_HOSTS: &[&str] = &[
    "accounts.google.com",
    "github.com",
    "login.microsoftonline.com",
    "appleid.apple.com",
];

pub fn normalize_optional_https_origin(raw: Option<&str>) -> Option<Url> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.host_str().is_none()
    {
        return None;
    }
    let mut origin = parsed;
    origin.set_path("");
    origin.set_query(None);
    origin.set_fragment(None);
    Some(origin)
}

pub fn normalize_optional_https_origin_string(raw: Option<&str>) -> Option<String> {
    normalize_optional_https_origin(raw).map(|u| u.as_str().trim_end_matches('/').to_string())
}

fn is_same_https_origin(origin: &Url, target: &Url) -> bool {
    target.username().is_empty()
        && target.password().is_none()
        && origin.scheme() == "https"
        && target.scheme() == "https"
        && origin.host().is_some()
        && origin.host() == target.host()
        && origin.port_or_known_default() == target.port_or_known_default()
}

fn is_federated_idp_https_url(target: &Url) -> bool {
    target.username().is_empty()
        && target.password().is_none()
        && target.scheme() == "https"
        && target.port_or_known_default() == Some(443)
        && target
            .host_str()
            .is_some_and(|host| FEDERATED_IDP_HTTPS_HOSTS.iter().any(|h| host.eq_ignore_ascii_case(h)))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceNavigationPolicy {
    pub paired_origin: Url,
    pub console_origin: Option<Url>,
    pub oidc_origin: Option<Url>,
    pub oauth_callback_port: Option<u16>,
    pub auth_in_progress: bool,
}

impl WorkspaceNavigationPolicy {
    pub fn new(
        paired_origin: Url,
        console_origin: Option<Url>,
        oidc_origin: Option<Url>,
        oauth_callback_port: Option<u16>,
        auth_in_progress: bool,
    ) -> Self {
        let is_https_paired = paired_origin.scheme() == "https";
        let effective_console = if is_https_paired {
            console_origin.or_else(|| Url::parse(DEFAULT_CONSOLE_ORIGIN).ok())
        } else {
            None
        };
        let effective_oidc = if is_https_paired { oidc_origin } else { None };
        Self {
            paired_origin,
            console_origin: effective_console,
            oidc_origin: effective_oidc,
            oauth_callback_port,
            auth_in_progress: auth_in_progress || oauth_callback_port.is_some(),
        }
    }

    pub fn is_auth_path(path: &str) -> bool {
        path == "/login"
            || path.starts_with("/login/")
            || path == "/api/auth"
            || path.starts_with("/api/auth/")
            || path == "/api/mcp/oauth"
            || path.starts_with("/api/mcp/oauth/")
    }

    pub fn is_exact_oauth_callback(&self, target: &Url) -> bool {
        let Some(port) = self.oauth_callback_port else {
            return false;
        };
        target.username().is_empty()
            && target.password().is_none()
            && target.scheme() == "http"
            && target.host_str() == Some("127.0.0.1")
            && target.port() == Some(port)
            && target.path() == "/oauth/callback"
    }

    pub fn evaluate_navigation(&mut self, target: &Url) -> bool {
        if !target.username().is_empty() || target.password().is_some() {
            return false;
        }
        if self.is_exact_oauth_callback(target) {
            return true;
        }
        let target_scheme = target.scheme();
        if target_scheme != "https"
            && !(target_scheme == "http" && is_loopback_host(&self.paired_origin))
        {
            return false;
        }
        if is_allowed_remote_navigation(&self.paired_origin, target) {
            if Self::is_auth_path(target.path()) {
                self.auth_in_progress = true;
            }
            return true;
        }
        if self.auth_in_progress
            && self.paired_origin.scheme() == "https"
            && target_scheme == "https"
        {
            let matches_console = self
                .console_origin
                .as_ref()
                .is_some_and(|origin| is_same_https_origin(origin, target));
            let matches_default_console = Url::parse(DEFAULT_CONSOLE_ORIGIN)
                .ok()
                .is_some_and(|origin| is_same_https_origin(&origin, target));
            let matches_oidc = self
                .oidc_origin
                .as_ref()
                .is_some_and(|origin| is_same_https_origin(origin, target));
            return matches_console
                || matches_default_console
                || matches_oidc
                || is_federated_idp_https_url(target);
        }
        false
    }

    pub fn on_top_level_page_load(&mut self, url: &Url) {
        if self.oauth_callback_port.is_none()
            && is_allowed_remote_navigation(&self.paired_origin, url)
            && !Self::is_auth_path(url.path())
        {
            self.auth_in_progress = false;
        }
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn audit_capabilities(
    cockpit_json: &str,
    remote_json: &str,
    tauri_conf_json: &str,
    cargo_toml: &str,
) -> Result<(), String> {
    if cargo_toml.contains("tauri-plugin-shell") {
        return Err("Cargo.toml must not depend on tauri-plugin-shell".to_string());
    }

    let cockpit: Value = serde_json::from_str(cockpit_json)
        .map_err(|e| format!("Invalid cockpit.json: {e}"))?;
    if let Some(windows) = cockpit.get("windows") {
        let is_empty = windows.as_array().is_some_and(|arr| arr.is_empty());
        if !is_empty {
            return Err(
                "cockpit.json must not specify non-empty windows; use webviews: [\"main\"]"
                    .to_string(),
            );
        }
    }
    let cockpit_webviews = cockpit
        .get("webviews")
        .and_then(|v| v.as_array())
        .ok_or("cockpit.json missing webviews array")?;
    if cockpit_webviews.len() != 1 || cockpit_webviews[0].as_str() != Some("main") {
        return Err("cockpit.json must attach exclusively to webviews [\"main\"]".to_string());
    }
    if cockpit.get("remote").is_some() {
        return Err("cockpit.json must not declare remote URLs".to_string());
    }
    let cockpit_perms = cockpit
        .get("permissions")
        .and_then(|v| v.as_array())
        .ok_or("cockpit.json missing permissions array")?;
    let mut perm_set: HashSet<&str> = HashSet::new();
    for perm in cockpit_perms {
        let p = perm.as_str().unwrap_or("");
        if p.starts_with("shell:") || p.contains('*') {
            return Err(format!("cockpit.json contains forbidden permission: {p}"));
        }
        if !p.is_empty() {
            perm_set.insert(p);
        }
    }
    for cmd in REGISTERED_COMMANDS {
        let expected_perm = format!("allow-{}", cmd.replace('_', "-"));
        if !perm_set.contains(expected_perm.as_str()) {
            return Err(format!(
                "cockpit.json missing explicit permission '{expected_perm}' for command '{cmd}'"
            ));
        }
    }

    let remote: Value = serde_json::from_str(remote_json)
        .map_err(|e| format!("Invalid workspace-remote.json: {e}"))?;
    if let Some(windows) = remote.get("windows") {
        let is_empty = windows.as_array().is_some_and(|arr| arr.is_empty());
        if !is_empty {
            return Err(
                "workspace-remote.json must not specify non-empty windows; use webviews: [\"workspace-*\"]"
                    .to_string(),
            );
        }
    }
    let remote_webviews = remote
        .get("webviews")
        .and_then(|v| v.as_array())
        .ok_or("workspace-remote.json missing webviews array")?;
    if remote_webviews.len() != 1 || remote_webviews[0].as_str() != Some("workspace-*") {
        return Err("workspace-remote.json must attach to webviews [\"workspace-*\"]".to_string());
    }
    if remote.get("remote").is_some() {
        return Err("workspace-remote.json must not declare remote IPC access".to_string());
    }
    let remote_perms = remote
        .get("permissions")
        .and_then(|v| v.as_array())
        .ok_or("workspace-remote.json missing permissions array")?;
    if !remote_perms.is_empty() {
        return Err("workspace-remote.json permissions must be empty".to_string());
    }

    let conf: Value = serde_json::from_str(tauri_conf_json)
        .map_err(|e| format!("Invalid tauri.conf.json: {e}"))?;
    let with_global = conf
        .pointer("/app/withGlobalTauri")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    if with_global {
        return Err("tauri.conf.json must set app.withGlobalTauri = false".to_string());
    }
    let csp = conf
        .pointer("/app/security/csp")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if !csp.contains("connect-src 'self'") {
        return Err("tauri.conf.json CSP must lock connect-src 'self'".to_string());
    }
    let main_https_scheme = conf
        .pointer("/app/windows")
        .and_then(|v| v.as_array())
        .and_then(|windows| {
            windows
                .iter()
                .find(|w| w.get("label").and_then(|l| l.as_str()) == Some("main"))
        })
        .and_then(|w| w.get("useHttpsScheme"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !main_https_scheme {
        return Err("tauri.conf.json main window must set useHttpsScheme = true".to_string());
    }
    if let Some(resources) = conf.pointer("/bundle/resources").and_then(|v| v.as_object()) {
        for (src, dst) in resources {
            if src.ends_with(".ts") || dst.as_str().is_some_and(|d| d.ends_with(".ts")) {
                return Err(format!(
                    "tauri.conf.json bundle.resources must not ship raw TypeScript source '{src}'"
                ));
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        InlineWebviewBounds, REGISTERED_COMMANDS, WorkspaceNavigationPolicy, WorkspaceRouteTarget,
        audit_capabilities, build_workspace_target_url, is_allowed_remote_navigation,
        is_allowed_thread_rpc_method, normalize_local_origin, normalize_optional_https_origin,
        normalize_optional_https_origin_string, normalize_paired_origin,
        validate_external_https_url, validate_inline_bounds, validate_main_cockpit_caller,
        validate_thread_rpc_method,
    };
    use url::Url;

    #[test]
    fn pins_remote_navigation_to_exact_origin() {
        let paired = normalize_paired_origin("https://workspace.example.com/app").unwrap();
        assert_eq!(paired.as_str(), "https://workspace.example.com/");

        assert!(is_allowed_remote_navigation(
            &paired,
            &Url::parse("https://workspace.example.com/inbox?tab=1").unwrap()
        ));
        assert!(is_allowed_remote_navigation(
            &paired,
            &Url::parse("https://workspace.example.com:443/projects").unwrap()
        ));

        // Blocks scheme downgrade, port mismatch, third-party hosts, and dangerous schemes
        assert!(!is_allowed_remote_navigation(
            &paired,
            &Url::parse("http://workspace.example.com/").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &paired,
            &Url::parse("https://workspace.example.com:8443/").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &paired,
            &Url::parse("https://evil.example.com/").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &paired,
            &Url::parse("https://sub.workspace.example.com/").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &paired,
            &Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &paired,
            &Url::parse("file:///etc/passwd").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &paired,
            &Url::parse("javascript:alert(1)").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &paired,
            &Url::parse("data:text/html,<h1>hi</h1>").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &paired,
            &Url::parse("http://127.0.0.1:3000/").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &paired,
            &Url::parse("https://user:pass@workspace.example.com/").unwrap()
        ));
    }

    #[test]
    fn allows_explicit_localhost_dev_pairing_without_cross_port_escape() {
        let local = normalize_paired_origin("http://127.0.0.1:3000").unwrap();
        assert!(is_allowed_remote_navigation(
            &local,
            &Url::parse("http://127.0.0.1:3000/approvals").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &local,
            &Url::parse("http://127.0.0.1:8080/").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &local,
            &Url::parse("http://localhost:3000/").unwrap()
        ));
        assert!(normalize_paired_origin("http://workspace.example.com").is_err());
    }

    #[test]
    fn pins_local_mode_origin_strictly_to_loopback_ip_and_port() {
        let local = normalize_local_origin("http://127.0.0.1:4321/inbox").unwrap();
        assert_eq!(local.as_str(), "http://127.0.0.1:4321/");
        assert!(is_allowed_remote_navigation(
            &local,
            &Url::parse("http://127.0.0.1:4321/api/mcp").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &local,
            &Url::parse("http://127.0.0.1:4322/").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &local,
            &Url::parse("http://localhost:4321/").unwrap()
        ));
        assert!(!is_allowed_remote_navigation(
            &local,
            &Url::parse("https://workspace.example.com/").unwrap()
        ));
        assert!(normalize_local_origin("https://workspace.example.com").is_err());
        assert!(normalize_local_origin("http://127.0.0.1").is_err());
    }

    #[test]
    fn audits_tauri_capabilities_and_cargo_dependencies() {
        let cockpit = include_str!("../capabilities/cockpit.json");
        let remote = include_str!("../capabilities/workspace-remote.json");
        let conf = include_str!("../tauri.conf.json");
        let cargo = include_str!("../Cargo.toml");
        let build_rs = include_str!("../build.rs");
        audit_capabilities(cockpit, remote, conf, cargo).unwrap();

        for cmd in REGISTERED_COMMANDS {
            let quoted = format!("\"{cmd}\"");
            assert!(
                build_rs.contains(&quoted),
                "build.rs AppManifest::commands missing {quoted}"
            );
        }
    }

    #[test]
    fn enforces_main_cockpit_label_and_origin_in_release_and_debug() {
        let tauri_url = Url::parse("tauri://localhost/index.html").unwrap();
        let https_tauri_url = Url::parse("https://tauri.localhost/index.html").unwrap();
        let http_tauri_url = Url::parse("http://tauri.localhost/index.html").unwrap();
        let dev_url = Url::parse("http://127.0.0.1:1420/").unwrap();
        let remote_url = Url::parse("https://workspace.example.com/").unwrap();

        assert!(validate_main_cockpit_caller("main", &tauri_url, false).is_ok());
        assert!(validate_main_cockpit_caller("main", &https_tauri_url, false).is_ok());
        assert!(validate_main_cockpit_caller("main", &dev_url, true).is_ok());

        // Plain HTTP tauri.localhost must stay rejected when useHttpsScheme = true
        assert!(validate_main_cockpit_caller("main", &http_tauri_url, false).is_err());
        assert!(validate_main_cockpit_caller("main", &http_tauri_url, true).is_err());
        // Dev server URL rejected in release builds
        assert!(validate_main_cockpit_caller("main", &dev_url, false).is_err());
        // Remote URL rejected even on main label
        assert!(validate_main_cockpit_caller("main", &remote_url, true).is_err());
        // Workspace window label rejected even with local URL
        assert!(validate_main_cockpit_caller("workspace-test", &tauri_url, true).is_err());
        assert!(validate_main_cockpit_caller("workspace-local", &dev_url, true).is_err());
    }

    #[test]
    fn validates_external_https_urls_strictly() {
        assert_eq!(
            validate_external_https_url("https://docs.owneverything.org/guide")
                .unwrap()
                .as_str(),
            "https://docs.owneverything.org/guide"
        );
        assert!(validate_external_https_url("http://example.com").is_err());
        assert!(validate_external_https_url("file:///etc/passwd").is_err());
        assert!(validate_external_https_url("javascript:alert(1)").is_err());
        assert!(validate_external_https_url("tauri://localhost").is_err());
        assert!(validate_external_https_url("https://user:pass@example.com").is_err());
        assert!(validate_external_https_url("   ").is_err());
    }

    #[test]
    fn validates_thread_rpc_method_allowlist() {
        for allowed in [
            "thread.list",
            "thread.create",
            "thread.createAndSend",
            "thread.get",
            "thread.search",
            "thread.sendTurn",
            "thread.interrupt",
            "thread.enqueueFollowUp",
            "thread.editQueuedInput",
            "thread.reorderQueuedInput",
            "thread.cancelQueuedInput",
            "thread.resolveInteraction",
            "thread.queued.edit",
            "thread.queued.reorder",
            "thread.queued.cancel",
            "thread.interaction.resolve",
            "thread.archive",
            "thread.setDraft",
            "thread.markRead",
            "thread.setViewState",
            "thread.updateEnvironment",
            "thread.attachment.save",
            "thread.attachment.delete",
            "thread.gitStatus",
            "thread.gitDiff",
            "thread.gitStage",
            "thread.gitUnstage",
            "thread.gitRevertFile",
            "thread.worktree.inspect",
            "thread.worktree.remove",
            "thread.subscribe",
            "thread.unsubscribe",
            "thread.getEvents",
            "thread.getMessages",
            "thread.getMessageBlob",
            "workspace.subscribe",
            "workspace.unsubscribe",
            "draft.get",
            "draft.set",
            "draft.attachment.save",
            "draft.attachment.delete",
            "defaults.get",
            "defaults.set",
            "git.inspectRepo",
            "provider.list",
            "provider.listModels",
            "provider.probe",
            "provider.usage",
            "connection.list",
            "connection.refresh",
            "deviceGrant.list",
            "deviceGrant.grant",
            "deviceGrant.revoke",
            "automation.trigger",
            "automation.pause",
            "automation.resume",
            "automation.runs",
            "sidecar.retry",
            "repo.list",
            "repo.registerLocal",
            "repo.update",
            "repo.removeCheckout",
            "repo.ghProbe",
            "repo.ghList",
            "repo.ghClone",
            "thread.spawnChild",
            "thread.spawnBatch",
            "thread.setLead",
            "thread.setResolution",
            "thread.listChildren",
            "thread.attachRecord",
            "thread.retargetQueuedInput",
            "github.status",
            "github.discover",
            "github.connectStart",
            "github.selectRepos",
            "github.setSync",
            "github.disconnect",
            "github.syncThreadPr",
        ] {
            assert_eq!(validate_thread_rpc_method(allowed).unwrap(), allowed);
            assert!(is_allowed_thread_rpc_method(allowed));
        }

        assert!(!is_allowed_thread_rpc_method("set_byok_credentials"));
        for denied in [
            "",
            "initialize",
            "shutdown",
            "system_wake",
            "start_local_workspace",
            "migrate_local_to_cloud",
            "resolve_approval",
            "set_byok_credentials",
            "os.exec",
            "thread.unknown",
        ] {
            assert!(
                validate_thread_rpc_method(denied).is_err(),
                "expected denied thread rpc method: {denied}"
            );
            assert!(!is_allowed_thread_rpc_method(denied));
        }
    }

    #[test]
    fn builds_and_validates_workspace_target_urls() {
        let origin = normalize_paired_origin("https://workspace.example.com").unwrap();

        assert_eq!(
            build_workspace_target_url(&origin, None).unwrap().as_str(),
            "https://workspace.example.com/"
        );

        let module_only = WorkspaceRouteTarget {
            module: "crm".to_string(),
            record_type: None,
            record_id: None,
        };
        assert_eq!(
            build_workspace_target_url(&origin, Some(&module_only))
                .unwrap()
                .as_str(),
            "https://workspace.example.com/crm"
        );

        let docs_alias_only = WorkspaceRouteTarget {
            module: "docs".to_string(),
            record_type: None,
            record_id: None,
        };
        assert_eq!(
            build_workspace_target_url(&origin, Some(&docs_alias_only))
                .unwrap()
                .as_str(),
            "https://workspace.example.com/documents"
        );

        let doc_target = WorkspaceRouteTarget {
            module: "docs".to_string(),
            record_type: Some("document".to_string()),
            record_id: Some("doc_123&a=1?b=2".to_string()),
        };
        let doc_built = build_workspace_target_url(&origin, Some(&doc_target)).unwrap();
        assert_eq!(
            doc_built.as_str(),
            "https://workspace.example.com/documents?documentId=doc_123%26a%3D1%3Fb%3D2"
        );
        assert!(is_allowed_remote_navigation(&origin, &doc_built));

        let space_target = WorkspaceRouteTarget {
            module: "documents".to_string(),
            record_type: Some("space".to_string()),
            record_id: Some("space_42".to_string()),
        };
        let space_built = build_workspace_target_url(&origin, Some(&space_target)).unwrap();
        assert_eq!(
            space_built.as_str(),
            "https://workspace.example.com/documents?recordModule=documents&recordType=space&recordId=space_42"
        );
        assert!(is_allowed_remote_navigation(&origin, &space_built));

        let record_target = WorkspaceRouteTarget {
            module: "crm".to_string(),
            record_type: Some("deal".to_string()),
            record_id: Some("deal_123&rev=1?frag#x".to_string()),
        };
        let built = build_workspace_target_url(&origin, Some(&record_target)).unwrap();
        assert_eq!(
            built.as_str(),
            "https://workspace.example.com/crm?recordModule=crm&recordType=deal&recordId=deal_123%26rev%3D1%3Ffrag%23x"
        );
        assert!(is_allowed_remote_navigation(&origin, &built));

        // Reject missing pair (recordType without recordId or vice-versa)
        assert!(
            build_workspace_target_url(
                &origin,
                Some(&WorkspaceRouteTarget {
                    module: "crm".to_string(),
                    record_type: Some("deal".to_string()),
                    record_id: None,
                })
            )
            .is_err()
        );
        assert!(
            build_workspace_target_url(
                &origin,
                Some(&WorkspaceRouteTarget {
                    module: "crm".to_string(),
                    record_type: None,
                    record_id: Some("deal_1".to_string()),
                })
            )
            .is_err()
        );

        // Reject traversal, invalid chars, whitespace, uppercase module
        for bad_route in [
            WorkspaceRouteTarget {
                module: "../admin".to_string(),
                record_type: None,
                record_id: None,
            },
            WorkspaceRouteTarget {
                module: "CRM".to_string(),
                record_type: None,
                record_id: None,
            },
            WorkspaceRouteTarget {
                module: "crm".to_string(),
                record_type: Some("deal".to_string()),
                record_id: Some("..".to_string()),
            },
            WorkspaceRouteTarget {
                module: "crm".to_string(),
                record_type: Some("deal".to_string()),
                record_id: Some("../secret".to_string()),
            },
            WorkspaceRouteTarget {
                module: "crm".to_string(),
                record_type: Some("deal".to_string()),
                record_id: Some("has space".to_string()),
            },
            WorkspaceRouteTarget {
                module: "crm".to_string(),
                record_type: Some("deal".to_string()),
                record_id: Some("a\nb".to_string()),
            },
        ] {
            assert!(build_workspace_target_url(&origin, Some(&bad_route)).is_err());
        }

        // Verify remote origin pinning rejects cross-origin target
        let other_origin = normalize_paired_origin("https://other.example.com").unwrap();
        assert!(!is_allowed_remote_navigation(&other_origin, &built));
    }

    #[test]
    fn builds_approvals_deep_links_and_policy_view_urls() {
        let origin = normalize_paired_origin("https://workspace.example.com").unwrap();
        let approval_uuid = "550e8400-e29b-41d4-a716-446655440000";

        let approval_target = WorkspaceRouteTarget {
            module: "approvals".to_string(),
            record_type: Some("approval".to_string()),
            record_id: Some(approval_uuid.to_string()),
        };
        let approval_built = build_workspace_target_url(&origin, Some(&approval_target)).unwrap();
        assert_eq!(
            approval_built.as_str(),
            format!("https://workspace.example.com/approvals?id={approval_uuid}")
        );
        assert!(is_allowed_remote_navigation(&origin, &approval_built));

        let encoded_approval_target = WorkspaceRouteTarget {
            module: "approvals".to_string(),
            record_type: Some("approval".to_string()),
            record_id: Some("apr_1&view=policy#frag".to_string()),
        };
        let encoded_approval_built =
            build_workspace_target_url(&origin, Some(&encoded_approval_target)).unwrap();
        assert_eq!(
            encoded_approval_built.as_str(),
            "https://workspace.example.com/approvals?id=apr_1%26view%3Dpolicy%23frag"
        );
        assert!(is_allowed_remote_navigation(&origin, &encoded_approval_built));

        let policy_target = WorkspaceRouteTarget {
            module: "approvals".to_string(),
            record_type: Some("view".to_string()),
            record_id: Some("policy".to_string()),
        };
        let policy_built = build_workspace_target_url(&origin, Some(&policy_target)).unwrap();
        assert_eq!(
            policy_built.as_str(),
            "https://workspace.example.com/approvals?view=policy"
        );
        assert!(is_allowed_remote_navigation(&origin, &policy_built));

        for valid_view in ["queue", "history"] {
            let view_target = WorkspaceRouteTarget {
                module: "approvals".to_string(),
                record_type: Some("view".to_string()),
                record_id: Some(valid_view.to_string()),
            };
            let view_built = build_workspace_target_url(&origin, Some(&view_target)).unwrap();
            assert_eq!(
                view_built.as_str(),
                format!("https://workspace.example.com/approvals?view={valid_view}")
            );
            assert!(is_allowed_remote_navigation(&origin, &view_built));
        }

        // Reject unsafe approvals view names
        for bad_view in ["POLICY", "../admin", "policy&x=1", "policy?id=1"] {
            let bad_target = WorkspaceRouteTarget {
                module: "approvals".to_string(),
                record_type: Some("view".to_string()),
                record_id: Some(bad_view.to_string()),
            };
            assert!(
                build_workspace_target_url(&origin, Some(&bad_target)).is_err(),
                "expected error for approvals view '{bad_view}'"
            );
        }

        // Verify ADR 0094 Desktop handoff encodes /approvals?id=... and /approvals?view=policy cleanly
        let approval_handoff = super::build_desktop_handoff_url(
            &origin,
            "https://workspace.example.com/api/auth/desktop/handoff",
            "tok_abc.sig123",
            &approval_built,
        )
        .unwrap();
        let approval_frag: std::collections::HashMap<String, String> =
            url::form_urlencoded::parse(approval_handoff.fragment().unwrap().as_bytes())
                .into_owned()
                .collect();
        assert_eq!(
            approval_frag.get("next").map(String::as_str),
            Some(format!("/approvals?id={approval_uuid}").as_str())
        );

        let policy_handoff = super::build_desktop_handoff_url(
            &origin,
            "https://workspace.example.com/api/auth/desktop/handoff",
            "tok_abc.sig123",
            &policy_built,
        )
        .unwrap();
        let policy_frag: std::collections::HashMap<String, String> =
            url::form_urlencoded::parse(policy_handoff.fragment().unwrap().as_bytes())
                .into_owned()
                .collect();
        assert_eq!(
            policy_frag.get("next").map(String::as_str),
            Some("/approvals?view=policy")
        );
    }

    #[test]
    fn audit_capabilities_rejects_windows_pattern_on_multiwebview_windows() {
        let cockpit_with_windows = r#"{
            "identifier": "cockpit",
            "windows": ["main"],
            "webviews": ["main"],
            "permissions": ["allow-desktop-list-workspaces"]
        }"#;
        let remote = include_str!("../capabilities/workspace-remote.json");
        let conf = include_str!("../tauri.conf.json");
        let cargo = include_str!("../Cargo.toml");
        assert!(audit_capabilities(cockpit_with_windows, remote, conf, cargo).is_err());

        let cockpit = include_str!("../capabilities/cockpit.json");
        let remote_with_windows = r#"{
            "identifier": "workspace-remote",
            "windows": ["workspace-*"],
            "webviews": ["workspace-*"],
            "permissions": []
        }"#;
        assert!(audit_capabilities(cockpit, remote_with_windows, conf, cargo).is_err());
    }

    #[test]
    fn validates_inline_webview_bounds_strictly() {
        assert!(
            validate_inline_bounds(&InlineWebviewBounds {
                x: 48.0,
                y: 0.0,
                width: 900.0,
                height: 600.0,
            })
            .is_ok()
        );
        assert!(
            validate_inline_bounds(&InlineWebviewBounds {
                x: 0.0,
                y: 44.0,
                width: 1.0,
                height: 1.0,
            })
            .is_ok()
        );
        for bad in [
            InlineWebviewBounds {
                x: -1.0,
                y: 0.0,
                width: 100.0,
                height: 100.0,
            },
            InlineWebviewBounds {
                x: 0.0,
                y: -0.1,
                width: 100.0,
                height: 100.0,
            },
            InlineWebviewBounds {
                x: 0.0,
                y: 0.0,
                width: 0.5,
                height: 100.0,
            },
            InlineWebviewBounds {
                x: 0.0,
                y: 0.0,
                width: 100.0,
                height: 0.0,
            },
            InlineWebviewBounds {
                x: f64::NAN,
                y: 0.0,
                width: 100.0,
                height: 100.0,
            },
            InlineWebviewBounds {
                x: 0.0,
                y: 0.0,
                width: f64::INFINITY,
                height: 100.0,
            },
        ] {
            assert!(validate_inline_bounds(&bad).is_err(), "expected error for {bad:?}");
        }
    }

    #[test]
    fn workspace_navigation_policy_enforces_steady_state_and_scoped_sso_hops() {
        let paired = normalize_paired_origin("https://workspace.example.com").unwrap();
        let custom_console = normalize_optional_https_origin(Some("https://console.example.net/open?workspace=x"));
        let oidc = normalize_optional_https_origin(Some("https://idp.example.org/oauth2/authorize"));
        assert_eq!(
            normalize_optional_https_origin_string(Some("https://console.example.net/open")),
            Some("https://console.example.net".to_string())
        );
        assert!(normalize_optional_https_origin(Some("http://console.example.net")).is_none());
        assert!(normalize_optional_https_origin(Some("https://user:pass@console.example.net")).is_none());

        let mut policy = WorkspaceNavigationPolicy::new(
            paired.clone(),
            custom_console,
            oidc,
            None,
            false,
        );

        // Steady state: only paired_origin allowed
        assert!(policy.evaluate_navigation(&Url::parse("https://workspace.example.com/projects").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("https://cloud.owneverything.ai/open").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("https://console.example.net/open").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("https://idp.example.org/auth").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("https://accounts.google.com/o/oauth2").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("http://127.0.0.1:4444/oauth/callback").unwrap()));

        // Entering /login enables auth_in_progress and allows console, default console, OIDC, and federated IdPs
        assert!(policy.evaluate_navigation(&Url::parse("https://workspace.example.com/login?returnTo=/").unwrap()));
        assert!(policy.auth_in_progress);
        assert!(policy.evaluate_navigation(&Url::parse("https://cloud.owneverything.ai/open?workspace=workspace.example.com").unwrap()));
        assert!(policy.evaluate_navigation(&Url::parse("https://console.example.net/open?workspace=workspace.example.com").unwrap()));
        assert!(policy.evaluate_navigation(&Url::parse("https://idp.example.org/authorize").unwrap()));
        assert!(policy.evaluate_navigation(&Url::parse("https://accounts.google.com/o/oauth2/v2/auth").unwrap()));
        assert!(policy.evaluate_navigation(&Url::parse("https://github.com/login/oauth/authorize").unwrap()));
        assert!(policy.evaluate_navigation(&Url::parse("https://login.microsoftonline.com/common/oauth2/v2.0/authorize").unwrap()));
        assert!(policy.evaluate_navigation(&Url::parse("https://appleid.apple.com/auth/authorize").unwrap()));

        // Arbitrary third-party hosts, dangerous schemes, credentials, and loopback callback remain blocked
        assert!(!policy.evaluate_navigation(&Url::parse("https://evil.example.com/phish").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("http://cloud.owneverything.ai/open").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("https://user:pass@cloud.owneverything.ai/open").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("tauri://localhost/index.html").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("file:///etc/passwd").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("javascript:alert(1)").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("data:text/html,hi").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("blob:https://workspace.example.com/123").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("about:blank").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("http://127.0.0.1:4444/oauth/callback").unwrap()));

        // Off-origin or auth-route top-level page load must NOT clear auth_in_progress
        policy.on_top_level_page_load(&Url::parse("https://cloud.owneverything.ai/open").unwrap());
        assert!(policy.auth_in_progress);
        policy.on_top_level_page_load(&Url::parse("https://workspace.example.com/api/auth/console/sign-in").unwrap());
        assert!(policy.auth_in_progress);
        policy.on_top_level_page_load(&Url::parse("https://workspace.example.com/login").unwrap());
        assert!(policy.auth_in_progress);

        // Landing back on paired_origin outside auth routes snaps back to strict pinning
        policy.on_top_level_page_load(&Url::parse("https://workspace.example.com/").unwrap());
        assert!(!policy.auth_in_progress);
        assert!(!policy.evaluate_navigation(&Url::parse("https://cloud.owneverything.ai/open").unwrap()));
        assert!(!policy.evaluate_navigation(&Url::parse("https://accounts.google.com/o/oauth2").unwrap()));
    }

    #[test]
    fn workspace_navigation_policy_handles_oauth_loopback_and_local_mode() {
        let paired = normalize_paired_origin("https://workspace.example.com").unwrap();
        let mut oauth_policy = WorkspaceNavigationPolicy::new(
            paired.clone(),
            None,
            None,
            Some(54321),
            true,
        );
        assert!(oauth_policy.evaluate_navigation(&Url::parse("https://workspace.example.com/api/mcp/oauth/authorize").unwrap()));
        assert!(oauth_policy.evaluate_navigation(&Url::parse("https://cloud.owneverything.ai/open").unwrap()));
        assert!(oauth_policy.evaluate_navigation(&Url::parse("http://127.0.0.1:54321/oauth/callback?code=abc&state=xyz").unwrap()));
        // Wrong port, wrong host, wrong path remain blocked
        assert!(!oauth_policy.evaluate_navigation(&Url::parse("http://127.0.0.1:54322/oauth/callback").unwrap()));
        assert!(!oauth_policy.evaluate_navigation(&Url::parse("http://localhost:54321/oauth/callback").unwrap()));
        assert!(!oauth_policy.evaluate_navigation(&Url::parse("http://127.0.0.1:54321/other").unwrap()));
        // Top-level load on paired_origin does not clear auth_in_progress while OAuth callback port is active
        oauth_policy.on_top_level_page_load(&Url::parse("https://workspace.example.com/").unwrap());
        assert!(oauth_policy.auth_in_progress);

        // Local Mode never gets console/oidc/federated IdP hops even on /login
        let local = normalize_local_origin("http://127.0.0.1:4321").unwrap();
        let mut local_policy = WorkspaceNavigationPolicy::new(
            local,
            normalize_optional_https_origin(Some("https://cloud.owneverything.ai")),
            normalize_optional_https_origin(Some("https://idp.example.org")),
            None,
            false,
        );
        assert!(local_policy.console_origin.is_none());
        assert!(local_policy.oidc_origin.is_none());
        assert!(local_policy.evaluate_navigation(&Url::parse("http://127.0.0.1:4321/login").unwrap()));
        assert!(!local_policy.evaluate_navigation(&Url::parse("https://cloud.owneverything.ai/open").unwrap()));
        assert!(!local_policy.evaluate_navigation(&Url::parse("https://accounts.google.com/").unwrap()));
    }

    #[test]
    fn builds_home_route_and_fragment_only_desktop_handoff_url() {
        let paired = normalize_paired_origin("https://workspace.example.com").unwrap();
        let home_url = build_workspace_target_url(
            &paired,
            Some(&WorkspaceRouteTarget {
                module: "home".to_string(),
                record_type: None,
                record_id: None,
            }),
        )
        .unwrap();
        assert_eq!(home_url.as_str(), "https://workspace.example.com/");

        let projects_url = build_workspace_target_url(
            &paired,
            Some(&WorkspaceRouteTarget {
                module: "projects".to_string(),
                record_type: Some("task".to_string()),
                record_id: Some("task_42".to_string()),
            }),
        )
        .unwrap();
        let handoff = super::build_desktop_handoff_url(
            &paired,
            "https://workspace.example.com/api/auth/desktop/handoff",
            "tok_abc.sig123",
            &projects_url,
        )
        .unwrap();
        assert_eq!(handoff.path(), "/api/auth/desktop/handoff");
        assert!(handoff.query().is_none(), "handoff token must never be in query");
        let frag = handoff.fragment().unwrap();
        let parsed_frag: std::collections::HashMap<String, String> =
            url::form_urlencoded::parse(frag.as_bytes()).into_owned().collect();
        assert_eq!(parsed_frag.get("token").map(String::as_str), Some("tok_abc.sig123"));
        assert_eq!(
            parsed_frag.get("next").map(String::as_str),
            Some("/projects?recordModule=projects&recordType=task&recordId=task_42")
        );

        // Rejects cross-origin exchangeUrl, wrong path, or empty token
        assert!(super::build_desktop_handoff_url(
            &paired,
            "https://evil.example.com/api/auth/desktop/handoff",
            "tok_abc.sig123",
            &home_url,
        )
        .is_err());
        assert!(super::build_desktop_handoff_url(
            &paired,
            "https://workspace.example.com/login",
            "tok_abc.sig123",
            &home_url,
        )
        .is_err());
        assert!(super::build_desktop_handoff_url(
            &paired,
            "https://workspace.example.com/api/auth/desktop/handoff",
            "   ",
            &home_url,
        )
        .is_err());
    }

    #[test]
    fn parses_desktop_start_thread_handoff_and_blocks_navigation() {
        let valid = Url::parse(
            "oe-desktop://start-thread?prompt=Add%20a%20deal%0Afor%20Acme%00&title=Ask%20your%20AI",
        )
        .unwrap();
        let req = super::parse_desktop_start_thread_url(&valid).expect("valid start-thread URL");
        assert_eq!(req.prompt, "Add a deal\nfor Acme");
        assert_eq!(req.title.as_deref(), Some("Ask your AI"));

        // Empty prompt still cleanly opens a fresh draft thread
        let bare = Url::parse("oe-desktop://start-thread").unwrap();
        let bare_req = super::parse_desktop_start_thread_url(&bare).expect("bare start-thread URL");
        assert_eq!(bare_req.prompt, "");
        assert_eq!(bare_req.title, None);

        // Oversized inputs are clamped safely
        let oversized = Url::parse(&format!(
            "oe-desktop://start-thread?prompt={}&title={}",
            "x".repeat(4500),
            "y".repeat(300)
        ))
        .unwrap();
        let clamped = super::parse_desktop_start_thread_url(&oversized).expect("clamped");
        assert_eq!(clamped.prompt.chars().count(), super::DESKTOP_START_THREAD_MAX_PROMPT_CHARS);
        assert_eq!(
            clamped.title.as_deref().map(|s| s.chars().count()),
            Some(super::DESKTOP_START_THREAD_MAX_TITLE_CHARS)
        );

        // Rejects wrong scheme, host, credentials, port, or unexpected paths
        for rejected in [
            "https://start-thread?prompt=hi",
            "oe-desktop://other-host?prompt=hi",
            "oe-desktop://user@start-thread?prompt=hi",
            "oe-desktop://start-thread:8080?prompt=hi",
            "oe-desktop://start-thread/extra?prompt=hi",
        ] {
            assert!(
                super::parse_desktop_start_thread_url(&Url::parse(rejected).unwrap()).is_none(),
                "Expected {rejected} to be rejected"
            );
        }

        // WorkspaceNavigationPolicy itself continues to deny oe-desktop:// navigations
        let paired = normalize_paired_origin("https://workspace.example.com").unwrap();
        let mut policy = WorkspaceNavigationPolicy::new(paired, None, None, None, false);
        assert!(!policy.evaluate_navigation(&valid));
    }
}
