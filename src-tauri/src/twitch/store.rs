//! Where the Twitch tokens live: the OS credential store (Windows Credential
//! Manager), never a file. The worker sees only the `TokenStore` trait, so
//! tests hand it an in-memory fake.

use std::fmt;
use std::sync::Arc;

use keyring_core::{CredentialStore, Entry};
use serde::{Deserialize, Serialize};

/// The credential's service and account names.
pub const SERVICE: &str = "edge-deck";
pub const ACCOUNT: &str = "twitch";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Tokens {
    pub access: String,
    pub refresh: String,
}

/// Never prints the tokens.
impl fmt::Debug for Tokens {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Tokens { .. }")
    }
}

pub trait TokenStore: Send {
    /// The saved tokens; `None` when there are none (or they are unreadable).
    fn load(&self) -> Result<Option<Tokens>, String>;
    fn save(&self, tokens: &Tokens) -> Result<(), String>;
    /// Forget the tokens; fine when there are none.
    fn clear(&self) -> Result<(), String>;
}

/// The tokens as one JSON credential in a keyring-core store.
pub struct KeyringStore {
    entry: Result<Entry, String>,
}

impl KeyringStore {
    /// The credential in `store`, or every call failing with its error.
    fn new(store: Result<Arc<CredentialStore>, String>) -> Self {
        Self {
            entry: store.and_then(|store| {
                Entry::new_in_store(&store, SERVICE, ACCOUNT).map_err(|e| e.to_string())
            }),
        }
    }

    /// Windows Credential Manager; elsewhere every call fails with a message.
    pub fn platform() -> Self {
        Self::new(native_store())
    }
}

#[cfg(windows)]
fn native_store() -> Result<Arc<CredentialStore>, String> {
    windows_native_keyring_store::Store::new()
        .map(|store| store as Arc<CredentialStore>)
        .map_err(|e| e.to_string())
}

#[cfg(not(windows))]
fn native_store() -> Result<Arc<CredentialStore>, String> {
    Err("no credential store on this platform".into())
}

impl KeyringStore {
    fn entry(&self) -> Result<&Entry, String> {
        self.entry.as_ref().map_err(Clone::clone)
    }
}

impl TokenStore for KeyringStore {
    fn load(&self) -> Result<Option<Tokens>, String> {
        match self.entry()?.get_password() {
            Ok(json) => Ok(serde_json::from_str(&json).ok()),
            Err(keyring_core::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    fn save(&self, tokens: &Tokens) -> Result<(), String> {
        let json = serde_json::to_string(tokens).map_err(|e| e.to_string())?;
        self.entry()?.set_password(&json).map_err(|e| e.to_string())
    }

    fn clear(&self) -> Result<(), String> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring_core::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use keyring_core::{Error, mock};

    fn tokens() -> Tokens {
        Tokens {
            access: "synthetic-access".into(),
            refresh: "synthetic-refresh".into(),
        }
    }

    fn mock_store() -> (KeyringStore, Arc<CredentialStore>) {
        let store: Arc<CredentialStore> = mock::Store::new().unwrap();
        (KeyringStore::new(Ok(Arc::clone(&store))), store)
    }

    /// Make the store's next call on the credential fail.
    fn fail_next(store: &KeyringStore) {
        let entry = store.entry.as_ref().unwrap();
        let cred: &mock::Cred = entry.as_any().downcast_ref().unwrap();
        cred.set_error(Error::PlatformFailure("synthetic failure".into()));
    }

    #[test]
    fn saves_loads_and_clears_one_credential() {
        let (store, _keep) = mock_store();
        assert_eq!(store.load(), Ok(None));
        store.save(&tokens()).unwrap();
        assert_eq!(store.load(), Ok(Some(tokens())));
        let rotated = Tokens {
            refresh: "synthetic-refresh-2".into(),
            ..tokens()
        };
        store.save(&rotated).unwrap();
        assert_eq!(store.load(), Ok(Some(rotated)));
        store.clear().unwrap();
        assert_eq!(store.load(), Ok(None));
        // Clearing when there is nothing is fine.
        store.clear().unwrap();
    }

    #[test]
    fn the_credential_is_named_for_the_app() {
        let (store, _keep) = mock_store();
        let entry = store.entry.as_ref().unwrap();
        assert_eq!(
            entry.get_specifiers(),
            Some(("edge-deck".into(), "twitch".into()))
        );
    }

    #[test]
    fn an_unreadable_credential_counts_as_none() {
        let (store, _keep) = mock_store();
        store
            .entry
            .as_ref()
            .unwrap()
            .set_password("not json")
            .unwrap();
        assert_eq!(store.load(), Ok(None));
    }

    #[test]
    fn store_failures_are_messages() {
        let (store, _keep) = mock_store();
        fail_next(&store);
        assert!(store.load().unwrap_err().contains("synthetic failure"));
        fail_next(&store);
        assert!(store.save(&tokens()).is_err());
        store.save(&tokens()).unwrap();
        fail_next(&store);
        assert!(store.clear().is_err());
    }

    #[cfg(not(windows))]
    #[test]
    fn without_a_platform_store_every_call_fails() {
        let store = KeyringStore::platform();
        assert!(store.load().is_err());
        assert!(store.save(&tokens()).is_err());
        assert!(store.clear().is_err());
    }

    #[test]
    fn debug_never_prints_the_tokens() {
        assert_eq!(format!("{:?}", tokens()), "Tokens { .. }");
    }
}
