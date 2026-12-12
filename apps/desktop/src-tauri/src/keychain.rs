use keyring::{Entry, Error as KeyringError};

const SERVICE_NAME: &str = "com.owneverything.desktop";

pub trait TokenStore: Send + Sync {
    fn set_token(&self, workspace_id: &str, token: &str) -> Result<(), String>;
    fn get_token(&self, workspace_id: &str) -> Result<Option<String>, String>;
    fn delete_token(&self, workspace_id: &str) -> Result<(), String>;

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
    use super::{TokenStore, test_support::InMemoryTokenStore};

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
}
