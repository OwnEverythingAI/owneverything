use crate::ipc_policy::{
    InlineWebviewBounds, WorkspaceNavigationPolicy, is_allowed_remote_navigation,
};
use crate::keychain::{SecretString, generate_base64url_secret};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use url::Url;

pub const OAUTH_WEBVIEW_LABEL_PREFIX: &str = "workspace-oauth-";
pub const OAUTH_FLOW_TIMEOUT: Duration = Duration::from_secs(300);
const PER_CONN_READ_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_CALLBACK_REQUEST_BYTES: usize = 8 * 1024;
const MAX_CONCURRENT_CALLBACK_CONNS: usize = 16;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartOAuthPairingInput {
    pub base_url: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub bounds: Option<InlineWebviewBounds>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OAuthPairingStartResult {
    pub flow_id: String,
    pub base_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authorize_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthPairingStateEvent<W = crate::WorkspaceSummary> {
    pub status: String,
    pub flow_id: String,
    pub base_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authorize_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<W>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone)]
pub struct OAuthPkcePair {
    pub code_verifier: SecretString,
    pub state: SecretString,
    pub webview_verifier: SecretString,
}

impl fmt::Debug for OAuthPkcePair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthPkcePair")
            .field("code_verifier", &"[REDACTED]")
            .field("state", &"[REDACTED]")
            .field("webview_verifier", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone)]
pub struct OAuthExchangeRequest {
    pub base_url: String,
    pub client_id: String,
    pub code: SecretString,
    pub redirect_uri: String,
    pub code_verifier: SecretString,
    pub webview_verifier: Option<SecretString>,
}

impl fmt::Debug for OAuthExchangeRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthExchangeRequest")
            .field("base_url", &self.base_url)
            .field("client_id", &self.client_id)
            .field("code", &"[REDACTED]")
            .field("redirect_uri", &self.redirect_uri)
            .field("code_verifier", &"[REDACTED]")
            .field(
                "webview_verifier",
                &self.webview_verifier.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

impl OAuthExchangeRequest {
    pub fn to_sidecar_params(&self) -> serde_json::Value {
        let mut obj = serde_json::json!({
            "baseUrl": self.base_url,
            "clientId": self.client_id,
            "code": self.code.expose(),
            "redirectUri": self.redirect_uri,
            "codeVerifier": self.code_verifier.expose(),
        });
        if let Some(ref verifier) = self.webview_verifier
            && let Some(map) = obj.as_object_mut()
        {
            map.insert(
                "webviewVerifier".to_string(),
                serde_json::Value::String(verifier.expose().to_string()),
            );
        }
        obj
    }
}

pub struct ActiveOAuthFlow {
    pub flow_id: String,
    pub webview_label: String,
    pub base_url: String,
    pub authorize_url: Option<String>,
    pub cancel_tx: watch::Sender<bool>,
}

impl fmt::Debug for ActiveOAuthFlow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ActiveOAuthFlow")
            .field("flow_id", &self.flow_id)
            .field("webview_label", &self.webview_label)
            .field("base_url", &self.base_url)
            .field(
                "authorize_url",
                &self.authorize_url.as_ref().map(|_| "[PRESENT]"),
            )
            .finish()
    }
}

pub fn oauth_webview_label(flow_id: &str) -> String {
    format!("{OAUTH_WEBVIEW_LABEL_PREFIX}{flow_id}")
}

pub fn generate_flow_id() -> Result<String, String> {
    let mut bytes = [0u8; 12];
    getrandom::fill(&mut bytes).map_err(|e| format!("CSPRNG failure: {e}"))?;
    let mut hex = String::with_capacity(24);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

pub fn generate_pkce_pair() -> Result<OAuthPkcePair, String> {
    // 32 random bytes -> 43 base64url chars (no pad), matching RFC 7636 PKCE verifier.
    let code_verifier = generate_base64url_secret(32)?;
    // 24 random bytes -> 32 base64url chars (no pad) for CSRF state nonce.
    let state = generate_base64url_secret(24)?;
    // 32 random bytes -> 43 base64url chars for Desktop WebView handoff proof.
    let webview_verifier = generate_base64url_secret(32)?;
    Ok(OAuthPkcePair {
        code_verifier,
        state,
        webview_verifier,
    })
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

pub fn build_oauth_authorize_url(
    origin: &Url,
    client_id: &str,
    redirect_uri: &str,
    code_challenge: &str,
    state: &SecretString,
    request_desktop_session: bool,
) -> Result<Url, String> {
    let base = origin.as_str().trim_end_matches('/');
    let resource = format!("{base}/api/mcp");
    let scope = if request_desktop_session {
        "mcp desktop_session"
    } else {
        "mcp"
    };
    let mut url = origin.clone();
    url.set_path("/api/mcp/oauth/authorize");
    url.set_query(None);
    url.set_fragment(None);
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("code_challenge", code_challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", state.expose())
        .append_pair("resource", &resource)
        .append_pair("scope", scope);
    Ok(url)
}

#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug, Clone)]
pub struct OAuthAutoResumeTracker {
    pub paired_origin: Url,
    pub authorize_url: Url,
    pub saw_external_auth_hop: bool,
    pub auto_resumed_oauth: bool,
}

#[cfg_attr(not(test), allow(dead_code))]
impl OAuthAutoResumeTracker {
    pub fn new(paired_origin: Url, authorize_url: Url) -> Self {
        Self {
            paired_origin,
            authorize_url,
            saw_external_auth_hop: false,
            auto_resumed_oauth: false,
        }
    }

    pub fn record_navigation_url(&mut self, target: &Url) {
        if !is_allowed_remote_navigation(&self.paired_origin, target) && target.scheme() == "https"
        {
            self.saw_external_auth_hop = true;
        }
    }

    pub fn on_top_level_page_load(&mut self, is_finished: bool, url: &Url) -> Option<Url> {
        if !is_allowed_remote_navigation(&self.paired_origin, url) && url.scheme() == "https" {
            self.saw_external_auth_hop = true;
            return None;
        }
        if is_finished
            && self.saw_external_auth_hop
            && !self.auto_resumed_oauth
            && is_allowed_remote_navigation(&self.paired_origin, url)
            && !WorkspaceNavigationPolicy::is_auth_path(url.path())
        {
            self.auto_resumed_oauth = true;
            return Some(self.authorize_url.clone());
        }
        None
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum OAuthCallbackOutcome {
    Code(SecretString),
    Cancelled,
    Error(String),
    Timeout,
    FlowCancelled,
}

fn format_html_response(status_line: &str, title: &str, message: &str) -> Vec<u8> {
    let body = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title>\
        <style>body{{font-family:-apple-system,BlinkMacSystemFont,sans-serif;margin:48px auto;max-width:460px;padding:0 20px;color:#111;line-height:1.5}}h1{{font-size:18px;margin-bottom:8px}}p{{color:#444;font-size:14px}}</style>\
        </head><body><h1>{title}</h1><p>{message}</p></body></html>"
    );
    format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

fn format_plain_response(status_line: &str, body: &str) -> Vec<u8> {
    format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

async fn write_and_close(mut stream: TcpStream, bytes: &[u8]) {
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        let _ = stream.write_all(bytes).await;
        let _ = stream.flush().await;
        let _ = stream.shutdown().await;
    })
    .await;
}

enum HeaderReadResult {
    EmptyEof,
    TooLarge,
    Timeout,
    IoError,
    Headers(String),
}

async fn read_http_request_head(stream: &mut TcpStream) -> HeaderReadResult {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];

    let read_res = tokio::time::timeout(PER_CONN_READ_TIMEOUT, async {
        loop {
            match stream.read(&mut chunk).await {
                Ok(0) => {
                    if buf.is_empty() {
                        return HeaderReadResult::EmptyEof;
                    }
                    return HeaderReadResult::Headers(String::from_utf8_lossy(&buf).into_owned());
                }
                Ok(n) => {
                    if buf.len() + n > MAX_CALLBACK_REQUEST_BYTES {
                        return HeaderReadResult::TooLarge;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.windows(4).any(|w| w == b"\r\n\r\n")
                        || buf.windows(2).any(|w| w == b"\n\n")
                    {
                        return HeaderReadResult::Headers(
                            String::from_utf8_lossy(&buf).into_owned(),
                        );
                    }
                }
                Err(_) => return HeaderReadResult::IoError,
            }
        }
    })
    .await;

    match read_res {
        Ok(res) => res,
        Err(_) => HeaderReadResult::Timeout,
    }
}

enum CallbackSocketAction {
    Continue,
    Finish(OAuthCallbackOutcome),
}

async fn handle_callback_connection(
    mut stream: TcpStream,
    expected_state: &SecretString,
) -> CallbackSocketAction {
    let raw_head = match read_http_request_head(&mut stream).await {
        HeaderReadResult::EmptyEof => return CallbackSocketAction::Continue,
        HeaderReadResult::TooLarge => {
            write_and_close(stream, &format_plain_response("431 Request Header Fields Too Large", "Request too large")).await;
            return CallbackSocketAction::Continue;
        }
        HeaderReadResult::Timeout | HeaderReadResult::IoError => {
            write_and_close(stream, &format_plain_response("400 Bad Request", "Malformed request")).await;
            return CallbackSocketAction::Continue;
        }
        HeaderReadResult::Headers(h) => h,
    };

    let Some(request_line) = raw_head.lines().next() else {
        return CallbackSocketAction::Continue;
    };
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    let version = parts.next().unwrap_or("");
    if method.is_empty() || target.is_empty() || !version.starts_with("HTTP/") {
        write_and_close(stream, &format_plain_response("400 Bad Request", "Invalid HTTP request")).await;
        return CallbackSocketAction::Continue;
    }

    let parsed_target = Url::parse(&format!("http://127.0.0.1{target}"));
    let Ok(parsed_url) = parsed_target else {
        write_and_close(stream, &format_plain_response("400 Bad Request", "Invalid request target")).await;
        return CallbackSocketAction::Continue;
    };

    if method == "GET" && parsed_url.path() == "/favicon.ico" {
        write_and_close(stream, &format_plain_response("404 Not Found", "Not found")).await;
        return CallbackSocketAction::Continue;
    }

    if method != "GET" || parsed_url.path() != "/oauth/callback" {
        write_and_close(stream, &format_plain_response("400 Bad Request", "Invalid OAuth callback path")).await;
        return CallbackSocketAction::Continue;
    }

    let mut state_param: Option<String> = None;
    let mut code_param: Option<String> = None;
    let mut error_param: Option<String> = None;
    let mut error_desc_param: Option<String> = None;

    for (k, v) in parsed_url.query_pairs() {
        match k.as_ref() {
            "state" => state_param = Some(v.into_owned()),
            "code" => code_param = Some(v.into_owned()),
            "error" => error_param = Some(v.into_owned()),
            "error_description" => error_desc_param = Some(v.into_owned()),
            _ => {}
        }
    }

    let valid_state = state_param
        .as_deref()
        .is_some_and(|s| constant_time_eq(s.as_bytes(), expected_state.expose().as_bytes()));
    if !valid_state {
        write_and_close(
            stream,
            &format_html_response(
                "400 Bad Request",
                "Sign-in verification failed",
                "OAuth state verification failed. Please return to OwnEverything Desktop and try again.",
            ),
        )
        .await;
        return CallbackSocketAction::Finish(OAuthCallbackOutcome::Error(
            "OAuth state verification failed".to_string(),
        ));
    }

    if let Some(err_code) = error_param.filter(|s| !s.trim().is_empty()) {
        if err_code == "access_denied" {
            write_and_close(
                stream,
                &format_html_response(
                    "200 OK",
                    "Sign-in cancelled",
                    "You cancelled the sign-in request. Returning to OwnEverything Desktop...",
                ),
            )
            .await;
            return CallbackSocketAction::Finish(OAuthCallbackOutcome::Cancelled);
        }
        let msg = error_desc_param
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(err_code);
        write_and_close(
            stream,
            &format_html_response(
                "400 Bad Request",
                "Sign-in failed",
                "Could not complete sign-in. Please return to OwnEverything Desktop.",
            ),
        )
        .await;
        return CallbackSocketAction::Finish(OAuthCallbackOutcome::Error(msg));
    }

    if let Some(code) = code_param.filter(|s| !s.trim().is_empty()) {
        write_and_close(
            stream,
            &format_html_response(
                "200 OK",
                "Sign-in complete",
                "Sign-in complete — you can close this tab and return to OwnEverything Desktop.",
            ),
        )
        .await;
        return CallbackSocketAction::Finish(OAuthCallbackOutcome::Code(SecretString::new(code)));
    }

    write_and_close(
        stream,
        &format_plain_response("400 Bad Request", "Missing OAuth authorization code"),
    )
    .await;
    CallbackSocketAction::Continue
}

pub async fn await_oauth_callback(
    listener: TcpListener,
    expected_state: &SecretString,
    cancel_rx: &mut watch::Receiver<bool>,
    overall_timeout: Duration,
) -> OAuthCallbackOutcome {
    if *cancel_rx.borrow() {
        return OAuthCallbackOutcome::FlowCancelled;
    }

    let deadline = tokio::time::sleep(overall_timeout);
    tokio::pin!(deadline);
    let mut tasks = tokio::task::JoinSet::new();

    loop {
        tokio::select! {
            biased;
            res = cancel_rx.changed() => {
                if res.is_err() || *cancel_rx.borrow() {
                    tasks.abort_all();
                    return OAuthCallbackOutcome::FlowCancelled;
                }
            }
            _ = &mut deadline => {
                tasks.abort_all();
                return OAuthCallbackOutcome::Timeout;
            }
            Some(join_res) = tasks.join_next(), if !tasks.is_empty() => {
                if let Ok(CallbackSocketAction::Finish(outcome)) = join_res {
                    tasks.abort_all();
                    return outcome;
                }
            }
            accept_res = listener.accept(), if tasks.len() < MAX_CONCURRENT_CALLBACK_CONNS => {
                match accept_res {
                    Ok((stream, _)) => {
                        let expected = expected_state.clone();
                        tasks.spawn(async move {
                            handle_callback_connection(stream, &expected).await
                        });
                    }
                    Err(err) => {
                        tasks.abort_all();
                        return OAuthCallbackOutcome::Error(format!(
                            "OAuth loopback listener error: {err}"
                        ));
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        OAuthAutoResumeTracker, OAuthCallbackOutcome, OAuthExchangeRequest, OAuthPkcePair,
        await_oauth_callback, build_oauth_authorize_url, constant_time_eq, generate_flow_id,
        generate_pkce_pair, oauth_webview_label,
    };
    use crate::ipc_policy::normalize_paired_origin;
    use crate::keychain::SecretString;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::watch;
    use url::Url;

    #[test]
    fn pkce_generation_and_constant_time_eq_and_debug_redaction() {
        let pkce = generate_pkce_pair().unwrap();
        assert_eq!(pkce.code_verifier.expose().len(), 43);
        assert_eq!(pkce.state.expose().len(), 32);
        assert!(
            pkce.code_verifier
                .expose()
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        );
        assert!(
            pkce.state
                .expose()
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        );

        let flow_id = generate_flow_id().unwrap();
        assert_eq!(flow_id.len(), 24);
        assert!(oauth_webview_label(&flow_id).starts_with("workspace-oauth-"));

        assert!(constant_time_eq(b"abc123", b"abc123"));
        assert!(!constant_time_eq(b"abc123", b"abc124"));
        assert!(!constant_time_eq(b"abc123", b"abc12"));

        let dbg = format!("{pkce:?}");
        assert!(!dbg.contains(pkce.code_verifier.expose()));
        assert!(!dbg.contains(pkce.state.expose()));
        assert!(dbg.contains("[REDACTED]"));

        let req = OAuthExchangeRequest {
            base_url: "https://workspace.example.com".to_string(),
            client_id: "client_1".to_string(),
            code: SecretString::new("secret_auth_code_xyz".to_string()),
            redirect_uri: "http://127.0.0.1:40000/oauth/callback".to_string(),
            code_verifier: SecretString::new("secret_verifier_123".to_string()),
            webview_verifier: Some(SecretString::new("secret_webview_verifier_456".to_string())),
        };
        let req_dbg = format!("{req:?}");
        assert!(!req_dbg.contains("secret_auth_code_xyz"));
        assert!(!req_dbg.contains("secret_verifier_123"));
        assert!(!req_dbg.contains("secret_webview_verifier_456"));
        assert!(req_dbg.contains("[REDACTED]"));

        let origin = normalize_paired_origin("https://workspace.example.com").unwrap();
        let auth_url = build_oauth_authorize_url(
            &origin,
            "client_1",
            "http://127.0.0.1:40000/oauth/callback",
            "challenge_abc",
            &pkce.state,
            true,
        )
        .unwrap();
        assert_eq!(auth_url.path(), "/api/mcp/oauth/authorize");
        let query: std::collections::HashMap<String, String> =
            auth_url.query_pairs().into_owned().collect();
        assert_eq!(query.get("response_type").map(String::as_str), Some("code"));
        assert_eq!(query.get("client_id").map(String::as_str), Some("client_1"));
        assert_eq!(
            query.get("code_challenge_method").map(String::as_str),
            Some("S256")
        );
        assert_eq!(
            query.get("resource").map(String::as_str),
            Some("https://workspace.example.com/api/mcp")
        );
        assert_eq!(
            query.get("scope").map(String::as_str),
            Some("mcp desktop_session")
        );

        let legacy_auth_url = build_oauth_authorize_url(
            &origin,
            "client_1",
            "http://127.0.0.1:40000/oauth/callback",
            "challenge_abc",
            &pkce.state,
            false,
        )
        .unwrap();
        let legacy_query: std::collections::HashMap<String, String> =
            legacy_auth_url.query_pairs().into_owned().collect();
        assert_eq!(legacy_query.get("scope").map(String::as_str), Some("mcp"));
    }

    async fn send_http_and_read(port: u16, req: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(req.as_bytes()).await.unwrap();
        stream.flush().await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        String::from_utf8_lossy(&buf).into_owned()
    }

    #[tokio::test]
    async fn loopback_listener_handles_preconnect_favicon_bad_paths_and_valid_code() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let pkce = OAuthPkcePair {
            code_verifier: SecretString::new("v".repeat(43)),
            state: SecretString::new("expected_state_nonce_12345678901".to_string()),
            webview_verifier: SecretString::new("w".repeat(43)),
        };
        let (_tx, mut rx) = watch::channel(false);
        let expected_state = pkce.state.clone();

        let server = tokio::spawn(async move {
            await_oauth_callback(listener, &expected_state, &mut rx, Duration::from_secs(5)).await
        });

        // 1. Empty/EOF preconnect socket must not fail the listener
        let preconnect = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        drop(preconnect);

        // 2. /favicon.ico returns 404 and keeps listener alive
        let fav = send_http_and_read(
            port,
            "GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )
        .await;
        assert!(fav.starts_with("HTTP/1.1 404"));

        // 3. Non-GET or wrong path returns 400 and keeps listener alive
        let wrong_path = send_http_and_read(
            port,
            "GET /wrong HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )
        .await;
        assert!(wrong_path.starts_with("HTTP/1.1 400"));

        let wrong_method = send_http_and_read(
            port,
            "POST /oauth/callback HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n",
        )
        .await;
        assert!(wrong_method.starts_with("HTTP/1.1 400"));

        // 4. Valid GET /oauth/callback with matching state succeeds
        let ok = send_http_and_read(
            port,
            "GET /oauth/callback?code=auth_code_999&state=expected_state_nonce_12345678901 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )
        .await;
        assert!(ok.starts_with("HTTP/1.1 200 OK"));
        assert!(ok.contains("Sign-in complete"));

        let outcome = server.await.unwrap();
        match outcome {
            OAuthCallbackOutcome::Code(code) => assert_eq!(code.expose(), "auth_code_999"),
            other => panic!("expected Code outcome, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn loopback_listener_rejects_state_mismatch_and_handles_access_denied() {
        // State mismatch
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let expected = SecretString::new("expected_state_12345678901234567".to_string());
        let (_tx, mut rx) = watch::channel(false);
        let expected_clone = expected.clone();
        let server = tokio::spawn(async move {
            await_oauth_callback(listener, &expected_clone, &mut rx, Duration::from_secs(5)).await
        });

        let mismatch_resp = send_http_and_read(
            port,
            "GET /oauth/callback?code=abc&state=wrong_state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )
        .await;
        assert!(mismatch_resp.starts_with("HTTP/1.1 400"));
        assert_eq!(
            server.await.unwrap(),
            OAuthCallbackOutcome::Error("OAuth state verification failed".to_string())
        );

        // access_denied
        let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port2 = listener2.local_addr().unwrap().port();
        let (_tx2, mut rx2) = watch::channel(false);
        let expected_clone2 = expected.clone();
        let server2 = tokio::spawn(async move {
            await_oauth_callback(listener2, &expected_clone2, &mut rx2, Duration::from_secs(5))
                .await
        });

        let denied_resp = send_http_and_read(
            port2,
            "GET /oauth/callback?error=access_denied&state=expected_state_12345678901234567 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )
        .await;
        assert!(denied_resp.starts_with("HTTP/1.1 200 OK"));
        assert_eq!(server2.await.unwrap(), OAuthCallbackOutcome::Cancelled);
    }

    #[tokio::test]
    async fn loopback_listener_handles_cancellation_and_timeout() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let expected = SecretString::new("expected_state_12345678901234567".to_string());
        let (tx, mut rx) = watch::channel(false);
        let expected_clone = expected.clone();
        let server = tokio::spawn(async move {
            await_oauth_callback(listener, &expected_clone, &mut rx, Duration::from_secs(10)).await
        });
        tx.send(true).unwrap();
        assert_eq!(server.await.unwrap(), OAuthCallbackOutcome::FlowCancelled);

        let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (_tx2, mut rx2) = watch::channel(false);
        let server2 = tokio::spawn(async move {
            await_oauth_callback(listener2, &expected, &mut rx2, Duration::from_millis(30)).await
        });
        assert_eq!(server2.await.unwrap(), OAuthCallbackOutcome::Timeout);
    }

    #[test]
    fn oauth_auto_resume_tracker_handles_console_return_to_drop_once() {
        let origin = normalize_paired_origin("https://workspace.example.com").unwrap();
        let auth_url = Url::parse("https://workspace.example.com/api/mcp/oauth/authorize?client_id=c1").unwrap();
        let mut tracker = OAuthAutoResumeTracker::new(origin, auth_url.clone());

        // Direct login without external hop does not auto-resume
        assert_eq!(
            tracker.on_top_level_page_load(
                true,
                &Url::parse("https://workspace.example.com/login").unwrap()
            ),
            None
        );
        assert_eq!(
            tracker.on_top_level_page_load(
                true,
                &Url::parse("https://workspace.example.com/").unwrap()
            ),
            None
        );

        // External console hop sets flag, auth paths wait, landing on '/' triggers once
        tracker.record_navigation_url(&Url::parse("https://cloud.owneverything.ai/open").unwrap());
        assert!(tracker.saw_external_auth_hop);
        assert_eq!(
            tracker.on_top_level_page_load(
                true,
                &Url::parse("https://workspace.example.com/api/auth/console/sign-in").unwrap()
            ),
            None
        );
        assert_eq!(
            tracker.on_top_level_page_load(
                false,
                &Url::parse("https://workspace.example.com/").unwrap()
            ),
            None
        );
        assert_eq!(
            tracker.on_top_level_page_load(
                true,
                &Url::parse("https://workspace.example.com/").unwrap()
            ),
            Some(auth_url)
        );
        // Subsequent finished loads never loop
        assert_eq!(
            tracker.on_top_level_page_load(
                true,
                &Url::parse("https://workspace.example.com/projects").unwrap()
            ),
            None
        );
    }

    #[tokio::test]
    async fn loopback_listener_does_not_block_valid_callback_on_stalled_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let expected = SecretString::new("state_xyz_123".to_string());
        let (_tx, mut rx) = watch::channel(false);
        let expected_clone = expected.clone();
        let server = tokio::spawn(async move {
            await_oauth_callback(listener, &expected_clone, &mut rx, Duration::from_secs(10)).await
        });

        let mut slow_stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        slow_stream.write_all(b"GET /oauth").await.unwrap();
        slow_stream.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;

        let valid_fut = send_http_and_read(
            port,
            "GET /oauth/callback?code=good_code&state=state_xyz_123 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        );
        let valid_res = tokio::time::timeout(Duration::from_millis(500), valid_fut).await;
        assert!(
            valid_res.is_ok(),
            "stalled TCP connection blocked subsequent valid OAuth callback for >500ms"
        );
        let outcome = tokio::time::timeout(Duration::from_millis(500), server).await;
        assert!(
            matches!(outcome, Ok(Ok(OAuthCallbackOutcome::Code(_)))),
            "expected immediate Code outcome, got {outcome:?}"
        );
        drop(slow_stream);
    }

    #[tokio::test]
    async fn loopback_listener_cancels_promptly_while_socket_connected() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let expected = SecretString::new("state_xyz_123".to_string());
        let (tx, mut rx) = watch::channel(false);
        let server = tokio::spawn(async move {
            await_oauth_callback(listener, &expected, &mut rx, Duration::from_secs(10)).await
        });

        let mut slow_stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        slow_stream.write_all(b"GET /oauth").await.unwrap();
        slow_stream.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;

        tx.send(true).unwrap();
        let outcome = tokio::time::timeout(Duration::from_millis(500), server).await;
        assert!(
            matches!(outcome, Ok(Ok(OAuthCallbackOutcome::FlowCancelled))),
            "cancel blocked while stalled socket connected: {outcome:?}"
        );
        drop(slow_stream);
    }
}
