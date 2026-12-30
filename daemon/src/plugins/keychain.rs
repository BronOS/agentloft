//! The system's keychain, for the one key of the secret store (ADR 0076). Nothing else in agentloft reaches it.
//!
//! macOS remembers which program may read an item by that program's signature. A build signed with an Apple certificate stays the same
//! program across updates; an ad hoc one is a new program each time, and macOS would ask the person after every update. So
//! [`Keychain::usable`] refuses a build without such a signature.
//!
//! A debug build never opens the person's keychain: it takes the one a test names (`--plugin-test`, `keychain`), or none.

use std::path::Path;
use std::sync::Arc;

pub const KEY_LEN: usize = 32;
pub type Key = [u8; KEY_LEN];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeychainError {
    /// The person said no, or nobody can be asked.
    Refused,
    /// No such item.
    Missing,
    Failed(String),
}

/// One item per id. A call may wait for the person, whom the system asks.
pub trait Keychain: Send + Sync {
    /// Whether a key may be put here by this build; `Err` says why not, in words for the person.
    fn usable(&self) -> Result<(), String>;
    fn get(&self, id: &str) -> Result<Key, KeychainError>;
    /// Adds a new item, never over one.
    fn add(&self, id: &str, key: &Key) -> Result<(), KeychainError>;
    fn delete(&self, id: &str) -> Result<(), KeychainError>;
}

/// No keychain: another system, or a debug build without a test's own.
pub struct NoKeychain(pub &'static str);

impl Keychain for NoKeychain {
    fn usable(&self) -> Result<(), String> {
        Err(self.0.into())
    }
    fn get(&self, _: &str) -> Result<Key, KeychainError> {
        Err(KeychainError::Failed(self.0.into()))
    }
    fn add(&self, _: &str, _: &Key) -> Result<(), KeychainError> {
        Err(KeychainError::Failed(self.0.into()))
    }
    fn delete(&self, _: &str) -> Result<(), KeychainError> {
        Err(KeychainError::Failed(self.0.into()))
    }
}

/// The keychain this daemon uses; `test` is the file a test names.
#[cfg(target_os = "macos")]
pub fn system(test: Option<&Path>) -> Arc<dyn Keychain> {
    match test {
        Some(path) => Arc::new(mac::Mac::at(path)),
        None if cfg!(debug_assertions) => Arc::new(NoKeychain("a debug build does not use the keychain")),
        None => Arc::new(mac::Mac::login()),
    }
}

#[cfg(not(target_os = "macos"))]
pub fn system(_: Option<&Path>) -> Arc<dyn Keychain> {
    Arc::new(NoKeychain("agentloft uses a keychain on a Mac only"))
}

#[cfg(target_os = "macos")]
mod mac {
    use std::path::{Path, PathBuf};
    use std::str::FromStr;

    use security_framework::base::Error;
    use security_framework::os::macos::code_signing::{Flags, SecCode, SecRequirement};
    use security_framework::os::macos::keychain::{KeychainUserInteractionLock, SecKeychain};
    use security_framework::os::macos::keychain_item::SecKeychainItem;
    use security_framework::os::macos::passwords::{SecKeychainItemPassword, find_generic_password};

    use super::{Key, Keychain, KeychainError};

    /// The items' name in Keychain Access.
    const SERVICE: &str = "agentloft secrets";
    const NOT_FOUND: i32 = -25300;
    /// No right to it, cancelled, wrong password, nobody may be asked.
    const REFUSED: [i32; 3] = [-25293, -128, -25308];

    pub struct Mac {
        /// `None`: the person's default (login) keychain.
        file: Option<PathBuf>,
        /// A test never makes macOS ask.
        _quiet: Option<KeychainUserInteractionLock>,
    }

    impl Mac {
        pub fn login() -> Mac {
            Mac { file: None, _quiet: None }
        }

        pub fn at(file: &Path) -> Mac {
            Mac { file: Some(file.to_path_buf()), _quiet: SecKeychain::disable_user_interaction().ok() }
        }

        /// The item, in any keychain macOS searches: the person may have made another one the default since. Never for a build
        /// that may not use the keychain, which macOS would ask about.
        fn find(&self, id: &str) -> Result<(SecKeychainItemPassword, SecKeychainItem), KeychainError> {
            self.usable().map_err(KeychainError::Failed)?;
            match &self.file {
                Some(_) => find_generic_password(Some(&[self.open()?]), SERVICE, id),
                None => find_generic_password(None, SERVICE, id),
            }
            .map_err(said)
        }

        fn open(&self) -> Result<SecKeychain, KeychainError> {
            match &self.file {
                Some(file) => SecKeychain::open(file),
                None => SecKeychain::default(),
            }
            .map_err(said)
        }
    }

    fn said(e: Error) -> KeychainError {
        match e.code() {
            NOT_FOUND => KeychainError::Missing,
            code if REFUSED.contains(&code) => KeychainError::Refused,
            code => KeychainError::Failed(format!("the keychain answered {code}")),
        }
    }

    impl Keychain for Mac {
        fn usable(&self) -> Result<(), String> {
            if self.file.is_some() {
                return Ok(());
            }
            let signed = SecRequirement::from_str("anchor apple generic")
                .and_then(|r| SecCode::for_self(Flags::NONE)?.check_validity(Flags::NONE, &r));
            signed.map_err(|_| {
                "this build of agentloft is not signed with an Apple certificate, so macOS would ask for your password \
                 after every update"
                    .into()
            })
        }

        fn get(&self, id: &str) -> Result<Key, KeychainError> {
            let (value, _) = self.find(id)?;
            Key::try_from(value.as_ref()).map_err(|_| KeychainError::Failed("the keychain's item is not a key".into()))
        }

        fn add(&self, id: &str, key: &Key) -> Result<(), KeychainError> {
            self.open()?.add_generic_password(SERVICE, id, key).map_err(said)
        }

        fn delete(&self, id: &str) -> Result<(), KeychainError> {
            let (_, item) = self.find(id)?;
            item.delete();
            // `delete` does not say how it went.
            match self.get(id) {
                Err(KeychainError::Missing) => Ok(()),
                _ => Err(KeychainError::Failed("the keychain kept the item".into())),
            }
        }
    }
}
