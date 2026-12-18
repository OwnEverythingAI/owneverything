use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use url::Url;

pub const REGISTERED_COMMANDS: &[&str] = &[
    "desktop_list_workspaces",
    "desktop_pair_workspace",
    "desktop_unpair_workspace",
    "desktop_open_workspace_window",
    "desktop_get_local_mode_status",
    "desktop_start_local_mode",
    "desktop_stop_local_mode",
    "desktop_open_local_workspace_window",
    "desktop_migrate_local_to_cloud",
    "desktop_list_granted_folders",
    "desktop_add_granted_folder",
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
];

pub const ALLOWED_THREAD_RPC_METHODS: &[&str] = &[
    "thread.list",
    "thread.create",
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
    "git.inspectRepo",
    "provider.list",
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
            let mut segments = target
                .path_segments_mut()
                .map_err(|_| "Workspace origin cannot carry path segments".to_string())?;
            segments.clear();
            segments.push(normalized_module);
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
    window: &tauri::WebviewWindow<R>,
) -> Result<(), String> {
    let url = window
        .url()
        .map_err(|e| format!("Failed to inspect invoking WebView URL: {e}"))?;
    validate_main_cockpit_caller(window.label(), &url, cfg!(debug_assertions))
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
    let cockpit_windows = cockpit
        .get("windows")
        .and_then(|v| v.as_array())
        .ok_or("cockpit.json missing windows array")?;
    if cockpit_windows.len() != 1 || cockpit_windows[0].as_str() != Some("main") {
        return Err("cockpit.json must attach exclusively to [\"main\"]".to_string());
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
    let remote_windows = remote
        .get("windows")
        .and_then(|v| v.as_array())
        .ok_or("workspace-remote.json missing windows array")?;
    if remote_windows.len() != 1 || remote_windows[0].as_str() != Some("workspace-*") {
        return Err("workspace-remote.json must attach to [\"workspace-*\"]".to_string());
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
        REGISTERED_COMMANDS, WorkspaceRouteTarget, audit_capabilities, build_workspace_target_url,
        is_allowed_remote_navigation, is_allowed_thread_rpc_method, normalize_local_origin,
        normalize_paired_origin, validate_external_https_url, validate_main_cockpit_caller,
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
            "git.inspectRepo",
            "provider.list",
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
}
