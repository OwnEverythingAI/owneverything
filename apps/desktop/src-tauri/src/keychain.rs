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
#[allow(dead_code)]
pub const LOCAL_INSTALLATION_ID_KEY: &str = "local:installation_id";
#[allow(dead_code)]
pub const LOCAL_PERSONAL_TOKEN_KEY: &str = "local:personal_token";
#[allow(dead_code)]
pub const LOCAL_OWNER_EMAIL_KEY: &str = "local:owner_email";
#[allow(dead_code)]
pub const LOCAL_OWNER_PASSWORD_KEY: &str = "local:owner_password";

pub fn validate_paired_workspace_id(workspace_id: &str) -> Result<(), String> {
    if workspace_id.is_empty() || workspace_id.len() > 128 {
        return Err("Workspace ID must be 1..=128 characters".to_string());
    }
    if workspace_id.starts_with("local:")
        || workspace_id.starts_with("paired:")
        || workspace_id.starts_with("byok:")
    {
        return Err("Workspace ID uses a reserved Keychain namespace prefix".to_string());
    }
    if !workspace_id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(
            "Workspace ID may only contain ASCII letters, digits, '.', '_', or '-'".to_string(),
        );
    }
    Ok(())
}

pub fn paired_token_key(workspace_id: &str) -> Result<String, String> {
    validate_paired_workspace_id(workspace_id)?;
    Ok(format!("paired:{workspace_id}:token"))
}

#[allow(dead_code)]
pub const ALLOWED_BYOK_PROVIDERS: &[&str] = &["anthropic", "openai", "google"];

#[allow(dead_code)]
pub fn validate_allowed_byok_provider_id(provider_id: &str) -> Result<&'static str, String> {
    ALLOWED_BYOK_PROVIDERS
        .iter()
        .copied()
        .find(|allowed| *allowed == provider_id)
        .ok_or_else(|| {
            format!(
                "Unsupported BYOK provider '{provider_id}' (expected one of: {})",
                ALLOWED_BYOK_PROVIDERS.join(", ")
            )
        })
}

#[allow(dead_code)]
pub fn validate_byok_provider_id(provider_id: &str) -> Result<&str, String> {
    if provider_id.is_empty() || provider_id.len() > 64 {
        return Err("BYOK provider ID must be 1..=64 characters".to_string());
    }
    if provider_id.contains(':')
        || provider_id.contains('/')
        || provider_id.contains('\\')
        || provider_id.contains("..")
    {
        return Err("BYOK provider ID contains forbidden path or namespace characters".to_string());
    }
    let bytes = provider_id.as_bytes();
    if !bytes[0].is_ascii_lowercase() {
        return Err("BYOK provider ID must start with a lowercase ASCII letter".to_string());
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
    {
        return Err(
            "BYOK provider ID may only contain lowercase ASCII letters, digits, '_', or '-'"
                .to_string(),
        );
    }
    Ok(provider_id)
}

#[allow(dead_code)]
pub fn byok_credential_key(provider_id: &str) -> Result<String, String> {
    let valid = validate_byok_provider_id(provider_id)?;
    Ok(format!("byok:{valid}"))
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
    let key = paired_token_key(workspace_id)?;
    store.set_token(&key, token)
}

pub fn get_paired_workspace_token(
    store: &dyn TokenStore,
    workspace_id: &str,
) -> Result<Option<String>, String> {
    let key = paired_token_key(workspace_id)?;
    Ok(store
        .get_token(&key)?
        .filter(|tok| !tok.trim().is_empty()))
}

pub fn has_paired_workspace_token(store: &dyn TokenStore, workspace_id: &str) -> bool {
    matches!(get_paired_workspace_token(store, workspace_id), Ok(Some(t)) if !t.is_empty())
}

pub fn delete_paired_workspace_token(
    store: &dyn TokenStore,
    workspace_id: &str,
) -> Result<(), String> {
    let key = paired_token_key(workspace_id)?;
    store.delete_token(&key)
}

fn generate_uuid_v4() -> Result<String, String> {
    let mut bytes = random_bytes(16)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let uuid = format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15],
    );
    wipe_bytes(&mut bytes);
    Ok(uuid)
}

#[allow(dead_code)]
pub fn ensure_local_installation_id(store: &dyn TokenStore) -> Result<String, String> {
    if let Some(existing) = get_local_installation_id(store)? {
        return Ok(existing);
    }
    let id = generate_uuid_v4()?;
    store.set_token(LOCAL_INSTALLATION_ID_KEY, &id)?;
    Ok(id)
}

#[allow(dead_code)]
pub fn get_local_installation_id(store: &dyn TokenStore) -> Result<Option<String>, String> {
    Ok(store
        .get_token(LOCAL_INSTALLATION_ID_KEY)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty()))
}

#[allow(dead_code)]
pub fn set_local_personal_token(store: &dyn TokenStore, token: &str) -> Result<(), String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err("Local personal token must not be empty".to_string());
    }
    store.set_token(LOCAL_PERSONAL_TOKEN_KEY, trimmed)
}

#[allow(dead_code)]
pub fn get_local_personal_token(store: &dyn TokenStore) -> Result<Option<String>, String> {
    Ok(store
        .get_token(LOCAL_PERSONAL_TOKEN_KEY)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty()))
}

#[allow(dead_code)]
pub fn delete_local_personal_token(store: &dyn TokenStore) -> Result<(), String> {
    store.delete_token(LOCAL_PERSONAL_TOKEN_KEY)
}

#[allow(dead_code)]
pub fn set_local_owner_email(store: &dyn TokenStore, email: &str) -> Result<(), String> {
    let trimmed = email.trim();
    if trimmed.is_empty() {
        return Err("Local owner email must not be empty".to_string());
    }
    store.set_token(LOCAL_OWNER_EMAIL_KEY, trimmed)
}

#[allow(dead_code)]
pub fn get_local_owner_email(store: &dyn TokenStore) -> Result<Option<String>, String> {
    Ok(store
        .get_token(LOCAL_OWNER_EMAIL_KEY)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty()))
}

#[allow(dead_code)]
pub fn delete_local_owner_email(store: &dyn TokenStore) -> Result<(), String> {
    store.delete_token(LOCAL_OWNER_EMAIL_KEY)
}

#[allow(dead_code)]
pub fn set_local_owner_password(store: &dyn TokenStore, password: &str) -> Result<(), String> {
    if password.is_empty() {
        return Err("Local owner password must not be empty".to_string());
    }
    store.set_token(LOCAL_OWNER_PASSWORD_KEY, password)
}

#[allow(dead_code)]
pub fn get_local_owner_password(store: &dyn TokenStore) -> Result<Option<SecretString>, String> {
    Ok(store
        .get_token(LOCAL_OWNER_PASSWORD_KEY)?
        .filter(|s| !s.is_empty())
        .map(SecretString::new))
}

#[allow(dead_code)]
pub fn delete_local_owner_password(store: &dyn TokenStore) -> Result<(), String> {
    store.delete_token(LOCAL_OWNER_PASSWORD_KEY)
}

#[allow(dead_code)]
pub fn set_byok_credential(
    store: &dyn TokenStore,
    provider_id: &str,
    secret: &str,
) -> Result<(), String> {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return Err("BYOK credential must not be empty".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("BYOK credential must not contain control characters".to_string());
    }
    let key = byok_credential_key(provider_id)?;
    store.set_token(&key, trimmed)
}

#[allow(dead_code)]
pub fn get_byok_credential(
    store: &dyn TokenStore,
    provider_id: &str,
) -> Result<Option<SecretString>, String> {
    let key = byok_credential_key(provider_id)?;
    Ok(store
        .get_token(&key)?
        .filter(|s| !s.trim().is_empty())
        .map(SecretString::new))
}

#[allow(dead_code)]
pub fn delete_byok_credential(store: &dyn TokenStore, provider_id: &str) -> Result<(), String> {
    let key = byok_credential_key(provider_id)?;
    store.delete_token(&key)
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
        LOCAL_AGENT_ENCRYPTION_KEY, LOCAL_AUTH_SECRET_KEY, LOCAL_INSTALLATION_ID_KEY,
        LOCAL_OWNER_EMAIL_KEY, LOCAL_OWNER_PASSWORD_KEY, LOCAL_PERSONAL_TOKEN_KEY,
        LOCAL_PG17_PASSWORD_KEY, SecretString, TokenStore, byok_credential_key,
        delete_byok_credential, delete_local_owner_email, delete_local_owner_password,
        delete_local_personal_token, delete_paired_workspace_token, ensure_local_installation_id,
        ensure_local_secrets, get_byok_credential, get_local_installation_id, get_local_owner_email,
        get_local_owner_password, get_local_personal_token, get_local_secrets,
        get_paired_workspace_token, has_local_secrets, has_paired_workspace_token,
        is_valid_agent_encryption_key, paired_token_key, set_byok_credential,
        set_local_owner_email, set_local_owner_password, set_local_personal_token,
        set_paired_workspace_token, test_support::InMemoryTokenStore, validate_byok_provider_id,
        wipe_bytes,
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
    fn paired_workspace_token_uses_strict_namespace_and_blocks_local_collision() {
        let store = InMemoryTokenStore::default();
        let secrets = ensure_local_secrets(&store).unwrap();
        assert_eq!(
            paired_token_key("ws_123.prod-1").unwrap(),
            "paired:ws_123.prod-1:token"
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

        // Local namespace keys & invalid IDs must never be readable or deletable via paired helpers
        for forbidden in [
            LOCAL_AGENT_ENCRYPTION_KEY,
            LOCAL_AUTH_SECRET_KEY,
            LOCAL_PG17_PASSWORD_KEY,
            LOCAL_INSTALLATION_ID_KEY,
            LOCAL_PERSONAL_TOKEN_KEY,
            LOCAL_OWNER_EMAIL_KEY,
            LOCAL_OWNER_PASSWORD_KEY,
            "local:anything",
            "paired:ws_123:token",
            "byok:openai",
            "",
            "../evil",
            &"a".repeat(129),
        ] {
            assert!(set_paired_workspace_token(&store, forbidden, "bad").is_err());
            assert!(get_paired_workspace_token(&store, forbidden).is_err());
            assert!(delete_paired_workspace_token(&store, forbidden).is_err());
            assert!(!has_paired_workspace_token(&store, forbidden));
        }

        // Local secrets remain completely intact
        assert_eq!(
            store.get_token(LOCAL_AGENT_ENCRYPTION_KEY).unwrap().as_deref(),
            Some(secrets.agent_encryption_key.expose())
        );

        delete_paired_workspace_token(&store, "ws_123").unwrap();
        assert!(!has_paired_workspace_token(&store, "ws_123"));
    }

    #[test]
    fn local_mode_connection_helpers_use_dedicated_keys_without_breaking_paired_validation() {
        let store = InMemoryTokenStore::default();
        assert_eq!(get_local_installation_id(&store).unwrap(), None);
        let id1 = ensure_local_installation_id(&store).unwrap();
        assert_eq!(id1.len(), 36);
        assert_eq!(get_local_installation_id(&store).unwrap(), Some(id1.clone()));
        assert_eq!(ensure_local_installation_id(&store).unwrap(), id1);
        assert!(store.has_token(LOCAL_INSTALLATION_ID_KEY));

        assert!(set_local_personal_token(&store, "   ").is_err());
        set_local_personal_token(&store, "oe_user_local_abc").unwrap();
        assert_eq!(
            get_local_personal_token(&store).unwrap(),
            Some("oe_user_local_abc".to_string())
        );
        assert_eq!(
            store.get_token(LOCAL_PERSONAL_TOKEN_KEY).unwrap(),
            Some("oe_user_local_abc".to_string())
        );
        delete_local_personal_token(&store).unwrap();
        assert_eq!(get_local_personal_token(&store).unwrap(), None);

        assert!(set_local_owner_email(&store, "  ").is_err());
        set_local_owner_email(&store, "local@owneverything.local").unwrap();
        assert_eq!(
            get_local_owner_email(&store).unwrap(),
            Some("local@owneverything.local".to_string())
        );
        delete_local_owner_email(&store).unwrap();
        assert_eq!(get_local_owner_email(&store).unwrap(), None);

        assert!(set_local_owner_password(&store, "").is_err());
        set_local_owner_password(&store, "super-long-csprng-password-12345").unwrap();
        let pw = get_local_owner_password(&store).unwrap().unwrap();
        assert_eq!(pw.expose(), "super-long-csprng-password-12345");
        assert_eq!(format!("{pw:?}"), "[REDACTED]");
        delete_local_owner_password(&store).unwrap();
        assert!(get_local_owner_password(&store).unwrap().is_none());
    }

    #[test]
    fn byok_provider_namespace_validation_isolates_credentials() {
        let store = InMemoryTokenStore::default();
        assert_eq!(validate_byok_provider_id("openai").unwrap(), "openai");
        assert_eq!(validate_byok_provider_id("anthropic-2").unwrap(), "anthropic-2");
        assert_eq!(byok_credential_key("gemini_api").unwrap(), "byok:gemini_api");

        for invalid in [
            "",
            "OpenAI",
            "1provider",
            "-provider",
            "byok:openai",
            "local:personal_token",
            "paired:ws1:token",
            "a:b",
            "../secret",
            "a/b",
            "a\\b",
            &"a".repeat(65),
        ] {
            assert!(
                validate_byok_provider_id(invalid).is_err(),
                "expected invalid byok provider id: {invalid}"
            );
            assert!(byok_credential_key(invalid).is_err());
        }

        assert!(set_byok_credential(&store, "openai", "  ").is_err());
        set_byok_credential(&store, "openai", "sk-test-12345").unwrap();
        assert_eq!(
            store.get_token("byok:openai").unwrap(),
            Some("sk-test-12345".to_string())
        );
        let loaded = get_byok_credential(&store, "openai").unwrap().unwrap();
        assert_eq!(loaded.expose(), "sk-test-12345");
        delete_byok_credential(&store, "openai").unwrap();
        assert!(get_byok_credential(&store, "openai").unwrap().is_none());

        // Control chars / newlines inside secrets are rejected
        assert!(set_byok_credential(&store, "openai", "sk-test\n12345").is_err());
        assert!(set_byok_credential(&store, "openai", "sk-test\012345").is_err());
    }

    #[test]
    fn allowed_byok_providers_are_strictly_scoped() {
        use super::{ALLOWED_BYOK_PROVIDERS, validate_allowed_byok_provider_id};

        assert_eq!(ALLOWED_BYOK_PROVIDERS, &["anthropic", "openai", "google"]);
        for allowed in ALLOWED_BYOK_PROVIDERS {
            assert_eq!(validate_allowed_byok_provider_id(allowed).unwrap(), *allowed);
        }
        for rejected in [
            "",
            "anthropic-2",
            "gemini_api",
            "OpenAI",
            "azure",
            "openai ",
            "byok:openai",
        ] {
            assert!(
                validate_allowed_byok_provider_id(rejected).is_err(),
                "expected unsupported BYOK provider: {rejected}"
            );
        }
    }
}
