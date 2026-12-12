use serde_json::Value;
use url::Url;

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
    for perm in cockpit_perms {
        let p = perm.as_str().unwrap_or("");
        if p.starts_with("shell:") || p.contains('*') {
            return Err(format!("cockpit.json contains forbidden permission: {p}"));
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

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        audit_capabilities, is_allowed_remote_navigation, normalize_local_origin,
        normalize_paired_origin,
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
        audit_capabilities(cockpit, remote, conf, cargo).unwrap();
    }
}
