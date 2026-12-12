use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use keyring::{Entry, Error as KeyringError};
use std::fmt;
use std::ptr;
use std::sync::atomic::{Ordering, compiler_fence};

const SERVICE_NAME: &str = "com.owneverything.desktop";

pub const LOCAL_PG17_PASSWORD_KEY: &str = "local:pg17:password";
pub const LOCAL_AUTH_SECRET_KEY: &str = "local:auth_secret";
pub const LOCAL_AGENT_ENCRYPTION_KEY: &str = "local:agent_encryption_key";

pub fn paired_token_key(workspace_id: &str) -> String {
    if workspace_id.starts_with("paired:") {
        workspace_id.to_string()
    } else {
        format!("paired:{workspace_id}:token")
    }
}

pub fn wipe_bytes(bytes: &mut [u8]) {
    for b in bytes.iter_mut() {
        // SAFETY: `b` is a valid mutable reference to an initialized byte in `bytes`.
        unsafe {
            ptr::write_volatile(b, 0);
        }
    }
    compiler_fence(Ordering::SeqCst);
}

pub fn wipe_string(s: &mut String) {
    // SAFETY: Writing ASCII `0x00` bytes preserves valid UTF-8 across the entire allocation.
    unsafe {
        wipe_bytes(s.as_bytes_mut());
    }
    s.clear();
}

/// Heap-allocated secret string that wipes its buffer on Drop and redacts Debug/Display output.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretString(String);

impl SecretString {
    pub fn new(value: String) -> Self {
        Self(value)
    }

    pub fn expose(&self) -> &str {
        &self.0
    }

    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        self.0.len()
    }
}

impl From<String> for SecretString {
    fn from(value: String) -> Self {
        Self::new(value)
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl fmt::Display for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        wipe_string(&mut self.0);
    }
}

#[derive(Clone)]
pub struct LocalSecrets {
    pub pg_password: SecretString,
    pub auth_secret: SecretString,
    pub agent_encryption_key: SecretString,
}

impl fmt::Debug for LocalSecrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LocalSecrets")
            .field("pg_password", &self.pg_password)
            .field("auth_secret", &self.auth_secret)
            .field("agent_encryption_key", &self.agent_encryption_key)
            .finish()
    }
}

pub trait TokenStore: Send + Sync {
    fn set_token(&self, workspace_id: &str, token: &str) -> Result<(), String>;
    fn get_token(&self, workspace_id: &str) -> Result<Option<String>, String>;
    fn delete_token(&self, workspace_id: &str) -> Result<(), String>;

    #[allow(dead_code)]
    fn has_token(&self, workspace_id: &str) -> bool {
        matches!(self.get_token(workspace_id), Ok(Some(t)) if !t.is_empty())
    }
}

pub struct KeyringTokenStore;

impl TokenStore for KeyringTokenStore {
    fn set_token(&self, workspace_id: &str, token: &str) -> Result<(), String> {
        let entry = Entry::new(SERVICE_NAME, workspace_id)
            .map_err(|e| format!("Failed to open OS Keychain entry: {e}"))?;
        entry
            .set_password(token)
            .map_err(|e| format!("Failed to store token in OS Keychain: {e}"))
    }

    fn get_token(&self, workspace_id: &str) -> Result<Option<String>, String> {
        let entry = Entry::new(SERVICE_NAME, workspace_id)
            .map_err(|e| format!("Failed to open OS Keychain entry: {e}"))?;
        match entry.get_password() {
            Ok(password) => Ok(Some(password)),
            Err(KeyringError::NoEntry) => Ok(None),
            Err(e) => Err(format!("Failed to read token from OS Keychain: {e}")),
        }
    }

    fn delete_token(&self, workspace_id: &str) -> Result<(), String> {
        let entry = Entry::new(SERVICE_NAME, workspace_id)
            .map_err(|e| format!("Failed to open OS Keychain entry: {e}"))?;
        match entry.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(e) => Err(format!("Failed to delete token from OS Keychain: {e}")),
        }
    }
}

fn random_bytes(len: usize) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; len];
    getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG failure: {e}"))?;
    Ok(buf)
}

pub fn generate_base64url_secret(num_bytes: usize) -> Result<SecretString, String> {
    let mut bytes = random_bytes(num_bytes)?;
    let encoded = URL_SAFE_NO_PAD.encode(&bytes);
    wipe_bytes(&mut bytes);
    Ok(SecretString::new(encoded))
}

pub fn generate_base64_key(num_bytes: usize) -> Result<SecretString, String> {
    let mut bytes = random_bytes(num_bytes)?;
    let encoded = STANDARD.encode(&bytes);
    wipe_bytes(&mut bytes);
    Ok(SecretString::new(encoded))
}

pub fn is_valid_agent_encryption_key(raw: &str) -> bool {
    if raw.len() != 44 || !raw.ends_with('=') {
        return false;
    }
    let bytes = raw.as_bytes();
    if !bytes[..43]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'+' || *b == b'/')
    {
        return false;
    }
    matches!(STANDARD.decode(raw), Ok(decoded) if decoded.len() == 32)
}

pub fn ensure_local_secrets(store: &dyn TokenStore) -> Result<LocalSecrets, String> {
    let pg_password = match store.get_token(LOCAL_PG17_PASSWORD_KEY)? {
        Some(existing) if !existing.trim().is_empty() => SecretString::new(existing),
        _ => {
            let generated = generate_base64url_secret(32)?;
            store.set_token(LOCAL_PG17_PASSWORD_KEY, generated.expose())?;
            generated
        }
    };

    let auth_secret = match store.get_token(LOCAL_AUTH_SECRET_KEY)? {
        Some(existing) if existing.len() >= 32 => SecretString::new(existing),
        _ => {
            let generated = generate_base64url_secret(48)?;
            store.set_token(LOCAL_AUTH_SECRET_KEY, generated.expose())?;
            generated
        }
    };

    let agent_encryption_key = match store.get_token(LOCAL_AGENT_ENCRYPTION_KEY)? {
        Some(existing) if is_valid_agent_encryption_key(&existing) => SecretString::new(existing),
        _ => {
            let generated = generate_base64_key(32)?;
            store.set_token(LOCAL_AGENT_ENCRYPTION_KEY, generated.expose())?;
            generated
        }
    };

    Ok(LocalSecrets {
        pg_password,
        auth_secret,
        agent_encryption_key,
    })
}

pub fn get_local_secrets(store: &dyn TokenStore) -> Result<Option<LocalSecrets>, String> {
    let Some(pg_password) = store
        .get_token(LOCAL_PG17_PASSWORD_KEY)?
        .filter(|v| !v.trim().is_empty())
    else {
        return Ok(None);
    };
    let Some(auth_secret) = store
        .get_token(LOCAL_AUTH_SECRET_KEY)?
        .filter(|v| v.len() >= 32)
    else {
        return Ok(None);
    };
    let Some(agent_encryption_key) = store
        .get_token(LOCAL_AGENT_ENCRYPTION_KEY)?
        .filter(|v| is_valid_agent_encryption_key(v))
    else {
        return Ok(None);
    };

    Ok(Some(LocalSecrets {
        pg_password: SecretString::new(pg_password),
        auth_secret: SecretString::new(auth_secret),
        agent_encryption_key: SecretString::new(agent_encryption_key),
    }))
}

pub fn has_local_secrets(store: &dyn TokenStore) -> bool {
    matches!(get_local_secrets(store), Ok(Some(_)))
}

pub fn set_paired_workspace_token(
    store: &dyn TokenStore,
    workspace_id: &str,
    token: &str,
) -> Result<(), String> {
    store.set_token(&paired_token_key(workspace_id), token)
}

pub fn get_paired_workspace_token(
    store: &dyn TokenStore,
    workspace_id: &str,
) -> Result<Option<String>, String> {
    let key = paired_token_key(workspace_id);
    if let Some(tok) = store.get_token(&key)?
        && !tok.trim().is_empty()
    {
        return Ok(Some(tok));
    }
    if key != workspace_id {
        return store.get_token(workspace_id);
    }
    Ok(None)
}

pub fn has_paired_workspace_token(store: &dyn TokenStore, workspace_id: &str) -> bool {
    matches!(get_paired_workspace_token(store, workspace_id), Ok(Some(t)) if !t.is_empty())
}

pub fn delete_paired_workspace_token(
    store: &dyn TokenStore,
    workspace_id: &str,
) -> Result<(), String> {
    let key = paired_token_key(workspace_id);
    store.delete_token(&key)?;
    if key != workspace_id {
        store.delete_token(workspace_id)?;
    }
    Ok(())
}

#[cfg(test)]
pub mod test_support {
    use super::TokenStore;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    pub struct InMemoryTokenStore {
        tokens: Mutex<HashMap<String, String>>,
    }

    impl TokenStore for InMemoryTokenStore {
        fn set_token(&self, workspace_id: &str, token: &str) -> Result<(), String> {
            self.tokens
                .lock()
                .map_err(|_| "Lock poisoned".to_string())?
                .insert(workspace_id.to_string(), token.to_string());
            Ok(())
        }

        fn get_token(&self, workspace_id: &str) -> Result<Option<String>, String> {
            Ok(self
                .tokens
                .lock()
                .map_err(|_| "Lock poisoned".to_string())?
                .get(workspace_id)
                .cloned())
        }

        fn delete_token(&self, workspace_id: &str) -> Result<(), String> {
            self.tokens
                .lock()
                .map_err(|_| "Lock poisoned".to_string())?
                .remove(workspace_id);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        LOCAL_AGENT_ENCRYPTION_KEY, LOCAL_AUTH_SECRET_KEY, LOCAL_PG17_PASSWORD_KEY, SecretString,
        TokenStore, delete_paired_workspace_token, ensure_local_secrets, get_local_secrets,
        get_paired_workspace_token, has_local_secrets, has_paired_workspace_token,
        is_valid_agent_encryption_key, paired_token_key, set_paired_workspace_token,
        test_support::InMemoryTokenStore, wipe_bytes,
    };

    #[test]
    fn token_store_roundtrip_and_delete() {
        let store = InMemoryTokenStore::default();
        assert!(!store.has_token("ws-1"));
        assert_eq!(store.get_token("ws-1").unwrap(), None);

        store.set_token("ws-1", "oe_user_secret_abc").unwrap();
        assert!(store.has_token("ws-1"));
        assert_eq!(
            store.get_token("ws-1").unwrap(),
            Some("oe_user_secret_abc".to_string())
        );

        store.delete_token("ws-1").unwrap();
        assert!(!store.has_token("ws-1"));
        assert_eq!(store.get_token("ws-1").unwrap(), None);
        // Deleting missing entry is idempotent
        store.delete_token("ws-1").unwrap();
    }

    #[test]
    fn secret_string_redacts_debug_display_and_wipes_bytes() {
        let secret = SecretString::new("super-secret-pg-password".to_string());
        assert_eq!(format!("{secret:?}"), "[REDACTED]");
        assert_eq!(format!("{secret}"), "[REDACTED]");
        assert_eq!(secret.expose(), "super-secret-pg-password");

        let mut raw = b"sensitive-buffer".to_vec();
        wipe_bytes(&mut raw);
        assert!(raw.iter().all(|b| *b == 0));
    }

    #[test]
    fn ensure_local_secrets_generates_valid_formats_and_persists_idempotently() {
        let store = InMemoryTokenStore::default();
        assert!(!has_local_secrets(&store));
        assert!(get_local_secrets(&store).unwrap().is_none());

        let first = ensure_local_secrets(&store).unwrap();
        assert_eq!(first.pg_password.len(), 43); // 32 bytes base64url no-pad
        assert_eq!(first.auth_secret.len(), 64); // 48 bytes base64url no-pad (>= 32 chars)
        assert!(is_valid_agent_encryption_key(
            first.agent_encryption_key.expose()
        ));
        assert!(format!("{first:?}").contains("[REDACTED]"));
        assert!(!format!("{first:?}").contains(first.pg_password.expose()));
        assert!(!format!("{first:?}").contains(first.auth_secret.expose()));
        assert!(!format!("{first:?}").contains(first.agent_encryption_key.expose()));

        assert!(has_local_secrets(&store));
        assert!(store.has_token(LOCAL_PG17_PASSWORD_KEY));
        assert!(store.has_token(LOCAL_AUTH_SECRET_KEY));
        assert!(store.has_token(LOCAL_AGENT_ENCRYPTION_KEY));

        // Second call returns the exact same secrets
        let second = ensure_local_secrets(&store).unwrap();
        assert_eq!(first.pg_password.expose(), second.pg_password.expose());
        assert_eq!(first.auth_secret.expose(), second.auth_secret.expose());
        assert_eq!(
            first.agent_encryption_key.expose(),
            second.agent_encryption_key.expose()
        );
    }

    #[test]
    fn paired_workspace_token_supports_namespaced_and_legacy_keys() {
        let store = InMemoryTokenStore::default();
        assert_eq!(paired_token_key("ws_123"), "paired:ws_123:token");
        assert_eq!(
            paired_token_key("paired:ws_123:token"),
            "paired:ws_123:token"
        );

        set_paired_workspace_token(&store, "ws_123", "oe_user_abc").unwrap();
        assert_eq!(
            store.get_token("paired:ws_123:token").unwrap(),
            Some("oe_user_abc".to_string())
        );
        assert!(has_paired_workspace_token(&store, "ws_123"));
        assert_eq!(
            get_paired_workspace_token(&store, "ws_123").unwrap(),
            Some("oe_user_abc".to_string())
        );

        // Legacy fallback check
        store.set_token("ws_legacy", "oe_user_legacy").unwrap();
        assert!(has_paired_workspace_token(&store, "ws_legacy"));
        assert_eq!(
            get_paired_workspace_token(&store, "ws_legacy").unwrap(),
            Some("oe_user_legacy".to_string())
        );

        delete_paired_workspace_token(&store, "ws_123").unwrap();
        delete_paired_workspace_token(&store, "ws_legacy").unwrap();
        assert!(!has_paired_workspace_token(&store, "ws_123"));
        assert!(!has_paired_workspace_token(&store, "ws_legacy"));
    }
}
