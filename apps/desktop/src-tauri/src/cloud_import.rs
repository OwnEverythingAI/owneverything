use super::{
    ActiveOAuthFlow, AppHandle, AppState, Duration, Emitter, OAuthCallbackOutcome, Url,
    await_oauth_callback, clear_oauth_flow_if_matches, generate_flow_id, generate_pkce_pair,
    ipc_policy::DEFAULT_CONSOLE_ORIGIN, oauth_webview_label, open_url_in_os_browser,
    restore_main_window,
};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(untagged)]
pub enum MigrationRequest {
    Guided { mode: GuidedMode },
    Manual(super::MigrateLocalToCloudInput),
}

#[derive(Deserialize)]
pub enum GuidedMode {
    #[serde(rename = "browser")]
    Browser,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grant {
    workspace_id: String,
    workspace_url: String,
    workspace_name: String,
    owner_email: String,
    import_token: String,
}

fn consent_url(redirect_uri: &str, state: &str, challenge: &str) -> Result<Url, String> {
    let mut url = Url::parse(DEFAULT_CONSOLE_ORIGIN)
        .map_err(|_| "Invalid Cloud console origin".to_string())?;
    url.set_path("/desktop/import");
    url.query_pairs_mut()
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("state", state)
        .append_pair("code_challenge", challenge);
    Ok(url)
}

/// The browser and renderer never receive the import grant or local credentials.
pub(super) async fn authorize<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    database_url: &str,
    pg_bin_dir: Option<&str>,
) -> Result<Value, String> {
    let proof = generate_pkce_pair()?;
    let check = state
        .sidecar
        .send_command(
            "cloud_import_preflight",
            json!({
                "databaseUrl": database_url, "pgBinDir": pg_bin_dir,
                "codeVerifier": proof.code_verifier.expose(),
            }),
        )
        .await?;
    let challenge = check["codeChallenge"]
        .as_str()
        .ok_or("Missing import challenge")?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Cannot open the sign-in listener: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}/oauth/callback");
    let url = consent_url(&redirect_uri, proof.state.expose(), challenge)?;
    let flow_id = generate_flow_id()?;
    let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);
    {
        let mut active = state
            .oauth_flow
            .lock()
            .map_err(|_| "Sign-in state unavailable")?;
        if active.is_some() {
            return Err("Finish the current sign-in before moving your workspace.".into());
        }
        *active = Some(ActiveOAuthFlow {
            flow_id: flow_id.clone(),
            webview_label: oauth_webview_label(&flow_id),
            base_url: DEFAULT_CONSOLE_ORIGIN.into(),
            authorize_url: Some(url.to_string()),
            cancel_tx,
        });
    }
    if let Err(err) = open_url_in_os_browser(url.as_str()) {
        clear_oauth_flow_if_matches(state, &flow_id);
        return Err(err);
    }
    let _ = app.emit_to("main", "desktop://migration-progress", json!({
        "step":"browser", "message":"Sign in to Cloud and confirm the destination in your browser.",
        "flowId":flow_id,
    }));
    let outcome = await_oauth_callback(
        listener,
        &proof.state,
        &mut cancel_rx,
        Duration::from_secs(20 * 60),
    )
    .await;
    let claimed = clear_oauth_flow_if_matches(state, &flow_id).is_some();
    if !claimed
        || *cancel_rx.borrow()
        || state
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
    {
        return Err("Cloud authorization cancelled.".into());
    }
    restore_main_window(app);
    let code = match outcome {
        OAuthCallbackOutcome::Code(code) => code,
        OAuthCallbackOutcome::Timeout => {
            return Err("Cloud authorization timed out. Please try again.".into());
        }
        OAuthCallbackOutcome::Cancelled | OAuthCallbackOutcome::FlowCancelled => {
            return Err("Cloud authorization cancelled.".into());
        }
        OAuthCallbackOutcome::Error(_) => {
            return Err("Cloud authorization failed. Please try again.".into());
        }
    };
    let value = state
        .sidecar
        .send_command(
            "cloud_import_exchange",
            json!({
                "cloudApiUrl": DEFAULT_CONSOLE_ORIGIN,
                "code": code.expose(),
                "codeVerifier": proof.code_verifier.expose(),
                "redirectUri": redirect_uri,
            }),
        )
        .await?;
    let grant: Grant = serde_json::from_value(value)
        .map_err(|_| "Cloud returned an incomplete import authorization")?;
    super::validate_paired_workspace_id(&grant.workspace_id)?;
    super::normalize_paired_origin(&grant.workspace_url)?;
    Ok(json!({
        "cloudApiUrl": DEFAULT_CONSOLE_ORIGIN,
        "workspaceId": grant.workspace_id,
        "workspaceName": grant.workspace_name,
        "expectedWorkspaceUrl": grant.workspace_url,
        "verifiedOwnerEmail": grant.owner_email,
        "cloudAuthToken": format!("Bearer {}", grant.import_token),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_request_uses_only_the_trusted_console_and_public_challenge() {
        let request: MigrationRequest = serde_json::from_value(json!({"mode":"browser"})).unwrap();
        assert!(matches!(request, MigrationRequest::Guided { .. }));
        let redirect = "http://127.0.0.1:52678/oauth/callback";
        let url = consent_url(redirect, "random_state", "challenge").unwrap();
        assert_eq!(url.origin().ascii_serialization(), DEFAULT_CONSOLE_ORIGIN);
        assert_eq!(url.path(), "/desktop/import");
        let pairs = url
            .query_pairs()
            .into_owned()
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(pairs.len(), 3);
        assert_eq!(pairs["redirect_uri"], redirect);
        assert_eq!(pairs["state"], "random_state");
        assert_eq!(pairs["code_challenge"], "challenge");
    }
}
