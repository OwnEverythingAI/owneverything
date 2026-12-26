use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tauri_plugin_updater::{Update, UpdaterExt};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateStatus {
    pub configured: bool,
    pub available: bool,
    pub current_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pub_date: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateInstallResult {
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub restarting: bool,
}

/// Returns `true` only when `plugins.updater` carries both a non-empty Ed25519
/// `pubkey` and at least one `https://` endpoint URL. Keyless dev builds and PR
/// smoke bundles omit `plugins.updater`, so the updater plugin is skipped cleanly
/// instead of failing app initialization.
pub fn is_updater_configured_from_config(config: &tauri::Config) -> bool {
    let Some(updater_cfg) = config.plugins.0.get("updater") else {
        return false;
    };
    let has_pubkey = updater_cfg
        .get("pubkey")
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty());
    let has_https_endpoint = updater_cfg
        .get("endpoints")
        .and_then(|v| v.as_array())
        .is_some_and(|arr| {
            arr.iter()
                .any(|e| e.as_str().is_some_and(|s| s.trim().starts_with("https://")))
        });
    has_pubkey && has_https_endpoint
}

pub async fn check_for_update<R: tauri::Runtime>(
    app: &AppHandle<R>,
) -> Result<DesktopUpdateStatus, String> {
    let current_version = app.package_info().version.to_string();
    if !is_updater_configured_from_config(app.config()) {
        return Ok(DesktopUpdateStatus {
            configured: false,
            available: false,
            current_version,
            version: None,
            notes: None,
            pub_date: None,
        });
    }

    let updater = app
        .updater()
        .map_err(|e| format!("Updater is unavailable: {e}"))?;
    let maybe_update = updater
        .check()
        .await
        .map_err(|e| format!("Failed to check for updates: {e}"))?;

    match maybe_update {
        Some(update) => Ok(DesktopUpdateStatus {
            configured: true,
            available: true,
            current_version,
            version: Some(update.version.clone()),
            notes: update.body.clone(),
            pub_date: update.date.map(|d| d.to_string()),
        }),
        None => Ok(DesktopUpdateStatus {
            configured: true,
            available: false,
            current_version,
            version: None,
            notes: None,
            pub_date: None,
        }),
    }
}

/// Checks for an update and downloads + Ed25519-verifies its payload BEFORE any
/// local services are stopped, so network or signature failures never interrupt
/// a running local workspace.
pub async fn download_verified_update<R: tauri::Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<(Update, Vec<u8>)>, String> {
    if !is_updater_configured_from_config(app.config()) {
        return Err("Automatic updates are not configured in this build".to_string());
    }
    let updater = app
        .updater()
        .map_err(|e| format!("Updater is unavailable: {e}"))?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|e| format!("Failed to check for updates: {e}"))?
    else {
        return Ok(None);
    };

    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|e| format!("Failed to download and verify update: {e}"))?;
    Ok(Some((update, bytes)))
}

#[cfg(test)]
mod tests {
    use super::is_updater_configured_from_config;

    fn config_with_plugins(plugins_json: serde_json::Value) -> tauri::Config {
        let mut cfg = tauri::Config::default();
        if let Some(map) = plugins_json.as_object() {
            for (k, v) in map {
                cfg.plugins.0.insert(k.clone(), v.clone());
            }
        }
        cfg
    }

    #[test]
    fn updater_config_requires_pubkey_and_https_endpoint() {
        assert!(!is_updater_configured_from_config(&tauri::Config::default()));

        let missing_pubkey = config_with_plugins(serde_json::json!({
            "updater": {
                "pubkey": "   ",
                "endpoints": ["https://github.com/OwnEverythingAI/owneverything/releases/latest/download/latest.json"]
            }
        }));
        assert!(!is_updater_configured_from_config(&missing_pubkey));

        let insecure_http = config_with_plugins(serde_json::json!({
            "updater": {
                "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk=",
                "endpoints": ["http://example.com/latest.json"]
            }
        }));
        assert!(!is_updater_configured_from_config(&insecure_http));

        let valid = config_with_plugins(serde_json::json!({
            "updater": {
                "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk=",
                "endpoints": ["https://github.com/OwnEverythingAI/owneverything/releases/latest/download/latest.json"]
            }
        }));
        assert!(is_updater_configured_from_config(&valid));
    }
}
