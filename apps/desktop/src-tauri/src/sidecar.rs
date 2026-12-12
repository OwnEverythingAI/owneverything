use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, oneshot};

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

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum InboundMessage {
    Ready {
        #[allow(dead_code)]
        pid: u32,
    },
    Response {
        id: String,
        ok: bool,
        #[serde(default)]
        result: Value,
        #[serde(default)]
        error: Option<String>,
    },
    Event {
        event: String,
        payload: Value,
    },
}

struct RunningSidecar {
    stdin: ChildStdin,
    _child: Child,
}

pub type SidecarEventCallback = Arc<dyn Fn(String, Value) + Send + Sync>;

pub struct SidecarSupervisor {
    script_path: PathBuf,
    node_bin: String,
    next_id: AtomicU64,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>,
    process: Arc<Mutex<Option<RunningSidecar>>>,
    on_event: SidecarEventCallback,
}

impl SidecarSupervisor {
    pub fn new(script_path: PathBuf, on_event: SidecarEventCallback) -> Self {
        #[cfg(debug_assertions)]
        let node_bin = std::env::var("OWNEVERYTHING_DESKTOP_NODE")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "node".to_string());
        #[cfg(not(debug_assertions))]
        let node_bin = "node".to_string();
        Self {
            script_path,
            node_bin,
            next_id: AtomicU64::new(1),
            pending: Arc::new(Mutex::new(HashMap::new())),
            process: Arc::new(Mutex::new(None)),
            on_event,
        }
    }

    pub fn resolve_bundled_script_path(res: &Path) -> Option<PathBuf> {
        let candidates = [
            res.join("sidecar").join("index.mjs"),
            res.join("index.mjs"),
            res.join("sidecar").join("index.ts"),
            res.join("index.ts"),
        ];
        candidates.into_iter().find(|p| p.exists())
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

    async fn ensure_started(&self) -> Result<(), String> {
        let mut guard = self.process.lock().await;
        if guard.is_some() {
            return Ok(());
        }

        let mut cmd = Command::new(&self.node_bin);
        cmd.arg(&self.script_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn Node sidecar ({}): {e}", self.node_bin))?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Sidecar stdin pipe unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Sidecar stdout pipe unavailable".to_string())?;

        let pending_map = Arc::clone(&self.pending);
        let process_slot = Arc::clone(&self.process);
        let on_event = Arc::clone(&self.on_event);

        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<InboundMessage>(trimmed) else {
                    continue;
                };
                match msg {
                    InboundMessage::Ready { .. } => {}
                    InboundMessage::Response {
                        id,
                        ok,
                        result,
                        error,
                    } => {
                        if let Some(tx) = pending_map.lock().await.remove(&id) {
                            if ok {
                                let _ = tx.send(Ok(result));
                            } else {
                                let _ = tx.send(Err(error.unwrap_or_else(|| {
                                    "Sidecar returned an unspecified error".to_string()
                                })));
                            }
                        }
                    }
                    InboundMessage::Event { event, payload } => {
                        on_event(event, payload);
                    }
                }
            }

            // Sidecar exited: clear handle and fail any in-flight requests cleanly.
            *process_slot.lock().await = None;
            let mut map = pending_map.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err("Sidecar process exited unexpectedly".to_string()));
            }
        });

        *guard = Some(RunningSidecar {
            stdin,
            _child: child,
        });
        Ok(())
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
        self.ensure_started().await?;

        let id = format!("cmd-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id.clone(), tx);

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
            if let Err(err) = running.stdin.write_all(line.as_bytes()).await {
                self.pending.lock().await.remove(&id);
                *guard = None;
                return Err(format!("Failed to write to sidecar stdin: {err}"));
            }
            if let Err(err) = running.stdin.flush().await {
                self.pending.lock().await.remove(&id);
                *guard = None;
                return Err(format!("Failed to flush sidecar stdin: {err}"));
            }
        }

        tokio::time::timeout(timeout, rx)
            .await
            .map_err(|_| format!("Sidecar command '{method}' timed out"))?
            .map_err(|_| "Sidecar response channel closed".to_string())?
    }

    pub async fn is_running(&self) -> bool {
        self.process.lock().await.is_some()
    }

    pub async fn shutdown(&self) {
        let has_proc = self.process.lock().await.is_some();
        if has_proc {
            let _ = self
                .send_command_with_timeout(
                    "shutdown",
                    serde_json::json!({}),
                    Duration::from_secs(10),
                )
                .await;
            *self.process.lock().await = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{SidecarSupervisor, SidecarWorkspacePayload};
    use std::fs;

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
            SidecarSupervisor::resolve_bundled_script_path(&base),
            Some(ts_path.clone())
        );

        fs::write(&mjs_path, "// mjs").unwrap();
        assert_eq!(
            SidecarSupervisor::resolve_bundled_script_path(&base),
            Some(mjs_path)
        );

        let _ = fs::remove_dir_all(&base);
    }
}
