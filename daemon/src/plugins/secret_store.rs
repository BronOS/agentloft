//! The secret store (ADRs 0010, 0017): plugins' secrets, secret settings and sign-ins, never in the SQLite store, a
//! log or stderr. This build has one backend, the key file: a 32-byte key in `<data>/plugins/secrets.key` (0600,
//! created once, never replaced) and every secret sealed with it (XChaCha20-Poly1305, a fresh nonce each write) in
//! `<data>/plugins/secrets.sealed`, written whole to a temporary file, synced and renamed. The keychain backend and
//! `aloft secrets migrate` come with packaging.
//!
//! **Locked** fails closed: the key file missing while the sealed file exists, a key file readable by others or of the
//! wrong length, or a sealed file that does not open. Then every read and write answers [`SecretError::Locked`]; a new
//! key is never made over old secrets.
//!
//! Each secret has a plugin, a scope (`app` or a project), a namespace and a name. The namespaces keep apart what a
//! plugin asked to keep (`secret:`), its secret settings (`setting:`) and its sign-ins (`oauth:`, which no plugin call
//! reads).

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};

/// The key file and the sealed file, in `<data>/plugins/`.
pub const KEY_FILE: &str = "secrets.key";
pub const SEALED_FILE: &str = "secrets.sealed";
/// The sealed file's first bytes, also bound into the seal.
const MAGIC: &[u8] = b"agentloft-secrets-1\n";
const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 24;
/// The longest secret, in bytes.
pub const MAX_VALUE: usize = 64 * 1024;
/// The most secrets one plugin keeps, every namespace and scope.
pub const MAX_PER_PLUGIN: usize = 1_000;
/// The longest name, in bytes.
pub const MAX_NAME: usize = 256;
/// The bytes of one plugin's secrets together (names and values): every write re-seals the whole store, so no plugin
/// may make it large.
pub const MAX_PLUGIN_BYTES: usize = 1 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Namespace {
    /// `ctx.secrets`.
    Secret,
    /// A setting of type `secret`.
    Setting,
    /// An oauth grant: no plugin call reads it.
    Oauth,
}

impl Namespace {
    fn as_str(self) -> &'static str {
        match self {
            Namespace::Secret => "secret",
            Namespace::Setting => "setting",
            Namespace::Oauth => "oauth",
        }
    }
}

/// Which secret.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SecretKey {
    pub plugin: String,
    /// `"app"` or a project's id.
    pub scope: String,
    pub namespace: Namespace,
    pub name: String,
}

impl SecretKey {
    fn entry(&self) -> String {
        format!("{}\u{0}{}\u{0}{}\u{0}{}", self.plugin, self.scope, self.namespace.as_str(), self.name)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Ready,
    Locked,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecretError {
    /// The store cannot be opened; nothing is read or written.
    Locked,
    /// A cap or a bad name.
    Limited(&'static str),
    /// Writing failed; the previous secrets stand.
    Failed(String),
}

impl std::fmt::Display for SecretError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SecretError::Locked => write!(f, "the secret store is locked"),
            SecretError::Limited(what) => write!(f, "secret store limit: {what}"),
            SecretError::Failed(e) => write!(f, "the secret store could not be written: {e}"),
        }
    }
}

impl std::error::Error for SecretError {}

/// The key-file backend.
pub struct KeyFile {
    dir: PathBuf,
    inner: Mutex<Inner>,
}

struct Inner {
    /// `None`: locked.
    open: Option<Open>,
}

struct Open {
    /// `None` until the first secret is kept (no key file is made before it is needed).
    key: Option<[u8; KEY_LEN]>,
    secrets: BTreeMap<String, String>,
}

impl std::fmt::Debug for KeyFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never the key or a value.
        f.debug_struct("KeyFile").field("dir", &self.dir).field("state", &self.state()).finish()
    }
}

impl KeyFile {
    /// Opens the store in `dir` (`<data>/plugins`, which must exist). Locked when the files say so.
    pub fn open(dir: &Path) -> KeyFile {
        KeyFile { dir: dir.to_path_buf(), inner: Mutex::new(Inner { open: read(dir) }) }
    }

    pub fn state(&self) -> State {
        if self.inner.lock().expect("secrets lock").open.is_some() { State::Ready } else { State::Locked }
    }

    pub fn get(&self, key: &SecretKey) -> Result<Option<String>, SecretError> {
        let inner = self.inner.lock().expect("secrets lock");
        let open = inner.open.as_ref().ok_or(SecretError::Locked)?;
        Ok(open.secrets.get(&key.entry()).cloned())
    }

    pub fn set(&self, key: &SecretKey, value: &str) -> Result<(), SecretError> {
        if key.name.is_empty() || key.name.len() > MAX_NAME || key.name.contains('\u{0}') {
            return Err(SecretError::Limited("a name is 1 to 256 bytes"));
        }
        if value.len() > MAX_VALUE {
            return Err(SecretError::Limited("64 KiB a secret"));
        }
        self.change(|secrets| {
            let entry = key.entry();
            let prefix = format!("{}\u{0}", key.plugin);
            if !secrets.contains_key(&entry)
                && secrets.keys().filter(|k| k.starts_with(&prefix)).count() >= MAX_PER_PLUGIN
            {
                return Err(SecretError::Limited("1,000 secrets a plugin"));
            }
            let others: usize = secrets
                .iter()
                .filter(|(k, _)| k.starts_with(&prefix) && **k != entry)
                .map(|(k, v)| k.len() + v.len())
                .sum();
            if others + entry.len() + value.len() > MAX_PLUGIN_BYTES {
                return Err(SecretError::Limited("1 MiB of secrets a plugin"));
            }
            secrets.insert(entry, value.to_string());
            Ok(())
        })
    }

    /// Whether it was there.
    pub fn delete(&self, key: &SecretKey) -> Result<bool, SecretError> {
        let mut had = false;
        self.change(|secrets| {
            had = secrets.remove(&key.entry()).is_some();
            Ok(())
        })?;
        Ok(had)
    }

    /// Deletes every secret of `plugin` ("Also delete its data and sign-ins").
    pub fn delete_plugin(&self, plugin: &str) -> Result<usize, SecretError> {
        let prefix = format!("{plugin}\u{0}");
        let mut gone = 0;
        self.change(|secrets| {
            let before = secrets.len();
            secrets.retain(|k, _| !k.starts_with(&prefix));
            gone = before - secrets.len();
            Ok(())
        })?;
        Ok(gone)
    }

    /// How many secrets `plugin` keeps (for the plugin page's "data and sign-ins").
    pub fn count(&self, plugin: &str) -> Result<usize, SecretError> {
        let inner = self.inner.lock().expect("secrets lock");
        let open = inner.open.as_ref().ok_or(SecretError::Locked)?;
        let prefix = format!("{plugin}\u{0}");
        Ok(open.secrets.keys().filter(|k| k.starts_with(&prefix)).count())
    }

    /// How many of `plugin`'s secrets are sign-ins (`oauth:`), in any scope.
    pub fn count_sign_ins(&self, plugin: &str) -> Result<usize, SecretError> {
        let inner = self.inner.lock().expect("secrets lock");
        let open = inner.open.as_ref().ok_or(SecretError::Locked)?;
        let prefix = format!("{plugin}\u{0}");
        let oauth = Namespace::Oauth.as_str();
        // `<plugin>\0<scope>\0<namespace>\0<name>`
        let is_sign_in = |rest: &str| rest.split('\u{0}').nth(1) == Some(oauth);
        Ok(open.secrets.keys().filter(|k| k.strip_prefix(&prefix).is_some_and(is_sign_in)).count())
    }

    /// The names `plugin` keeps in `scope` and `namespace` (never the values).
    pub fn names(&self, plugin: &str, scope: &str, namespace: Namespace) -> Result<Vec<String>, SecretError> {
        let inner = self.inner.lock().expect("secrets lock");
        let open = inner.open.as_ref().ok_or(SecretError::Locked)?;
        let prefix = format!("{plugin}\u{0}{scope}\u{0}{}\u{0}", namespace.as_str());
        Ok(open.secrets.keys().filter_map(|k| k.strip_prefix(&prefix)).map(str::to_string).collect())
    }

    /// Applies `f` to a copy, seals the copy to disk, and only then keeps it.
    fn change(
        &self,
        f: impl FnOnce(&mut BTreeMap<String, String>) -> Result<(), SecretError>,
    ) -> Result<(), SecretError> {
        let mut inner = self.inner.lock().expect("secrets lock");
        let open = inner.open.as_mut().ok_or(SecretError::Locked)?;
        let mut next = open.secrets.clone();
        f(&mut next)?;
        if next == open.secrets {
            return Ok(());
        }
        let key = match open.key {
            Some(k) => k,
            None => {
                let k = make_key(&self.dir)?;
                open.key = Some(k);
                k
            }
        };
        seal(&self.dir, &key, &next)?;
        open.secrets = next;
        Ok(())
    }
}

/// The store as the files leave it: `None` when locked.
fn read(dir: &Path) -> Option<Open> {
    let key_path = dir.join(KEY_FILE);
    let sealed_path = dir.join(SEALED_FILE);
    let key = match fs::symlink_metadata(&key_path) {
        Ok(meta) => {
            if !meta.is_file() || meta.permissions().mode() & 0o077 != 0 || meta.len() != KEY_LEN as u64 {
                return None;
            }
            let bytes = fs::read(&key_path).ok()?;
            Some(<[u8; KEY_LEN]>::try_from(bytes.as_slice()).ok()?)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return None,
    };
    let sealed = match fs::read(&sealed_path) {
        Ok(bytes) => Some(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return None,
    };
    match (key, sealed) {
        (None, Some(_)) => None,
        (key, None) => Some(Open { key, secrets: BTreeMap::new() }),
        (Some(key), Some(bytes)) => Some(Open { key: Some(key), secrets: unseal(&key, &bytes)? }),
    }
}

fn cipher(key: &[u8; KEY_LEN]) -> XChaCha20Poly1305 {
    XChaCha20Poly1305::new(key.into())
}

fn unseal(key: &[u8; KEY_LEN], bytes: &[u8]) -> Option<BTreeMap<String, String>> {
    let rest = bytes.strip_prefix(MAGIC)?;
    if rest.len() < NONCE_LEN {
        return None;
    }
    let (nonce, sealed) = rest.split_at(NONCE_LEN);
    let plain = cipher(key).decrypt(&XNonce::try_from(nonce).ok()?, Payload { msg: sealed, aad: MAGIC }).ok()?;
    serde_json::from_slice(&plain).ok()
}

fn failed(what: &str, path: &Path, e: std::io::Error) -> SecretError {
    SecretError::Failed(format!("{what} {}: {e}", path.display()))
}

/// A new key, in a file created here (never over one that exists).
fn make_key(dir: &Path) -> Result<[u8; KEY_LEN], SecretError> {
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .map_err(|e| failed("cannot create", dir, e))?;
    }
    let key: [u8; KEY_LEN] = rand::random();
    let path = dir.join(KEY_FILE);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .map_err(|e| failed("cannot create", &path, e))?;
    file.write_all(&key).and_then(|()| file.sync_all()).map_err(|e| failed("cannot write", &path, e))?;
    sync_dir(dir)?;
    Ok(key)
}

fn seal(dir: &Path, key: &[u8; KEY_LEN], secrets: &BTreeMap<String, String>) -> Result<(), SecretError> {
    let plain = serde_json::to_vec(secrets).map_err(|e| SecretError::Failed(e.to_string()))?;
    let nonce: [u8; NONCE_LEN] = rand::random();
    let sealed = cipher(key)
        .encrypt(&XNonce::from(nonce), Payload { msg: &plain, aad: MAGIC })
        .map_err(|_| SecretError::Failed("sealing failed".into()))?;
    let target = dir.join(SEALED_FILE);
    let tmp = dir.join(format!("{SEALED_FILE}.tmp"));
    let _ = fs::remove_file(&tmp);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| failed("cannot create", &tmp, e))?;
    let written = file
        .write_all(MAGIC)
        .and_then(|()| file.write_all(&nonce))
        .and_then(|()| file.write_all(&sealed))
        .and_then(|()| file.sync_all());
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        return Err(failed("cannot write", &tmp, e));
    }
    fs::rename(&tmp, &target).map_err(|e| failed("cannot rename", &tmp, e))?;
    sync_dir(dir)
}

fn sync_dir(dir: &Path) -> Result<(), SecretError> {
    File::open(dir).and_then(|f| f.sync_all()).map_err(|e| failed("cannot sync", dir, e))
}

/// One store per data folder in this process: the hub's port and the plugin manager (which deletes a plugin's
/// secrets on uninstall and counts them) share it, so there is one in-memory copy of the sealed file.
pub fn shared(data: &Path) -> std::sync::Arc<KeyFile> {
    use std::sync::{Arc, OnceLock, Weak};
    static OPEN: OnceLock<Mutex<BTreeMap<PathBuf, Weak<KeyFile>>>> = OnceLock::new();
    let dir = data.join("plugins");
    let mut open = OPEN.get_or_init(Default::default).lock().expect("secret stores");
    open.retain(|_, w| w.strong_count() > 0);
    if let Some(store) = open.get(&dir).and_then(Weak::upgrade) {
        return store;
    }
    let store = Arc::new(KeyFile::open(&dir));
    open.insert(dir, Arc::downgrade(&store));
    store
}

/// The secret store port for the hub: the key-file backend of the daemon's data folder.
pub fn build(deps: &super::hub::Deps) -> std::sync::Arc<dyn super::ports::SecretStore> {
    shared(&deps.data)
}

/// The port's key: the name carries its namespace (`secret:`, `setting:`, `oauth:`); a name without one is refused.
fn port_key(key: &super::ports::SecretKey) -> Result<SecretKey, agentloft_protocol::WireError> {
    let (namespace, name) = match key.name.split_once(':') {
        Some(("secret", n)) => (Namespace::Secret, n),
        Some(("setting", n)) => (Namespace::Setting, n),
        Some(("oauth", n)) => (Namespace::Oauth, n),
        _ => {
            return Err(agentloft_protocol::WireError::new(
                agentloft_protocol::ErrorCode::BadParams,
                "a secret's name starts with its namespace",
            ));
        }
    };
    Ok(SecretKey {
        plugin: key.plugin.0.clone(),
        scope: key.project.as_ref().map_or_else(|| "app".to_string(), |p| p.0.clone()),
        namespace,
        name: name.to_string(),
    })
}

/// A store error on the wire: locked is `unavailable` with the reason `locked`; a cap is `limited`.
pub fn wire(e: SecretError) -> agentloft_protocol::WireError {
    use agentloft_protocol::{ErrorCode, WireError};
    match e {
        SecretError::Locked => WireError::new(ErrorCode::Unavailable, "the secret store is locked")
            .because(agentloft_protocol::reason::LOCKED),
        SecretError::Limited(what) => WireError::new(ErrorCode::Limited, format!("secret store limit: {what}")),
        // The message names a path under the data folder and an OS error: never a value.
        SecretError::Failed(why) => WireError::new(ErrorCode::Failed, why),
    }
}

impl super::ports::SecretStore for KeyFile {
    fn get(&self, key: &super::ports::SecretKey) -> Result<Option<String>, agentloft_protocol::WireError> {
        KeyFile::get(self, &port_key(key)?).map_err(wire)
    }

    fn set(&self, key: &super::ports::SecretKey, value: &str) -> Result<(), agentloft_protocol::WireError> {
        KeyFile::set(self, &port_key(key)?, value).map_err(wire)
    }

    fn delete(&self, key: &super::ports::SecretKey) -> Result<(), agentloft_protocol::WireError> {
        KeyFile::delete(self, &port_key(key)?).map(|_| ()).map_err(wire)
    }

    fn state(&self) -> agentloft_protocol::SecretState {
        match KeyFile::state(self) {
            State::Ready => agentloft_protocol::SecretState::Ready,
            State::Locked => agentloft_protocol::SecretState::Locked,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(plugin: &str, ns: Namespace, name: &str) -> SecretKey {
        SecretKey { plugin: plugin.into(), scope: "app".into(), namespace: ns, name: name.into() }
    }

    fn folder() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    /// A plugin's secrets together are at most 1 MiB (names and values): one plugin cannot make every write of every
    /// plugin re-seal a store of tens of MiB. Replacing a value within the cap still works.
    #[test]
    fn a_plugins_secrets_are_capped_in_bytes() {
        let dir = folder();
        let store = KeyFile::open(dir.path());
        let big = "x".repeat(MAX_VALUE);
        let mut refused = None;
        for i in 0..20 {
            if let Err(e) = store.set(&key("dev.a.b", Namespace::Secret, &format!("k{i}")), &big) {
                refused = Some((i, e));
                break;
            }
        }
        let (at, e) = refused.expect("refused before 20 x 64 KiB");
        assert!(matches!(e, SecretError::Limited(_)), "{e:?}");
        assert!(at <= 16, "at {at}");
        store.set(&key("dev.a.b", Namespace::Secret, "k0"), "small").unwrap();
        store.set(&key("dev.a.c", Namespace::Secret, "k0"), &big).unwrap();
    }

    #[test]
    fn secrets_are_kept_sealed_across_a_restart() {
        let dir = folder();
        let store = KeyFile::open(dir.path());
        assert_eq!(store.state(), State::Ready);
        assert!(!dir.path().join(KEY_FILE).exists(), "no key before a secret");
        let token = key("dev.a.b", Namespace::Secret, "token");
        store.set(&token, "hunter2-plain-value").unwrap();
        let mode = |f: &str| fs::metadata(dir.path().join(f)).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(KEY_FILE), mode(SEALED_FILE)), (0o600, 0o600));
        let sealed = fs::read(dir.path().join(SEALED_FILE)).unwrap();
        assert!(!String::from_utf8_lossy(&sealed).contains("hunter2"), "sealed, not plain");
        assert!(!String::from_utf8_lossy(&sealed).contains("token"), "names are sealed too");
        let again = KeyFile::open(dir.path());
        assert_eq!(again.get(&token).unwrap().as_deref(), Some("hunter2-plain-value"));
        assert!(!format!("{again:?}").contains("hunter2"));
    }

    #[test]
    fn namespaces_and_plugins_are_apart() {
        let dir = folder();
        let store = KeyFile::open(dir.path());
        store.set(&key("dev.a.b", Namespace::Secret, "k"), "secret").unwrap();
        store.set(&key("dev.a.b", Namespace::Setting, "k"), "setting").unwrap();
        store.set(&key("dev.a.b", Namespace::Oauth, "k"), "oauth").unwrap();
        store.set(&key("dev.a.bc", Namespace::Secret, "k"), "other").unwrap();
        assert_eq!(store.get(&key("dev.a.b", Namespace::Setting, "k")).unwrap().as_deref(), Some("setting"));
        assert_eq!(store.names("dev.a.b", "app", Namespace::Secret).unwrap(), ["k"]);
        assert_eq!(store.count("dev.a.b").unwrap(), 3);
        assert_eq!(store.delete_plugin("dev.a.b").unwrap(), 3);
        assert_eq!(
            store.get(&key("dev.a.bc", Namespace::Secret, "k")).unwrap().as_deref(),
            Some("other"),
            "a prefix is not the plugin"
        );
        assert!(store.delete(&key("dev.a.bc", Namespace::Secret, "k")).unwrap());
        assert!(!store.delete(&key("dev.a.bc", Namespace::Secret, "k")).unwrap());
    }

    #[test]
    fn a_locked_store_answers_locked_and_never_makes_a_new_key() {
        // The key gone while secrets remain.
        let dir = folder();
        KeyFile::open(dir.path()).set(&key("dev.a.b", Namespace::Secret, "k"), "v").unwrap();
        let sealed = fs::read(dir.path().join(SEALED_FILE)).unwrap();
        fs::remove_file(dir.path().join(KEY_FILE)).unwrap();
        let store = KeyFile::open(dir.path());
        assert_eq!(store.state(), State::Locked);
        assert_eq!(store.get(&key("dev.a.b", Namespace::Secret, "k")), Err(SecretError::Locked));
        assert_eq!(store.set(&key("dev.a.b", Namespace::Secret, "x"), "v"), Err(SecretError::Locked));
        assert!(!dir.path().join(KEY_FILE).exists());
        assert_eq!(fs::read(dir.path().join(SEALED_FILE)).unwrap(), sealed, "the old secrets are untouched");

        // A key others can read.
        let dir = folder();
        KeyFile::open(dir.path()).set(&key("dev.a.b", Namespace::Secret, "k"), "v").unwrap();
        fs::set_permissions(dir.path().join(KEY_FILE), fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(KeyFile::open(dir.path()).state(), State::Locked);

        // A sealed file that does not open (another key, or damage).
        let dir = folder();
        KeyFile::open(dir.path()).set(&key("dev.a.b", Namespace::Secret, "k"), "v").unwrap();
        fs::remove_file(dir.path().join(KEY_FILE)).unwrap();
        let mut f =
            OpenOptions::new().write(true).create_new(true).mode(0o600).open(dir.path().join(KEY_FILE)).unwrap();
        f.write_all(&[7u8; KEY_LEN]).unwrap();
        assert_eq!(KeyFile::open(dir.path()).state(), State::Locked);
        let dir = folder();
        KeyFile::open(dir.path()).set(&key("dev.a.b", Namespace::Secret, "k"), "v").unwrap();
        let mut bytes = fs::read(dir.path().join(SEALED_FILE)).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 1;
        fs::write(dir.path().join(SEALED_FILE), bytes).unwrap();
        assert_eq!(KeyFile::open(dir.path()).state(), State::Locked);
    }

    #[test]
    fn caps_refuse() {
        let dir = folder();
        let store = KeyFile::open(dir.path());
        let big = "x".repeat(MAX_VALUE + 1);
        assert!(matches!(store.set(&key("dev.a.b", Namespace::Secret, "k"), &big), Err(SecretError::Limited(_))));
        assert!(matches!(store.set(&key("dev.a.b", Namespace::Secret, ""), "v"), Err(SecretError::Limited(_))));
        assert!(!dir.path().join(KEY_FILE).exists(), "a refused write makes no key");
    }

    #[test]
    fn the_port_keeps_namespaces_and_says_locked() {
        use crate::plugins::ports::{SecretKey as PortKey, SecretStore};
        use agentloft_protocol::{ErrorCode, PluginId, ProjectId};
        let data = folder();
        let store = shared(data.path());
        assert!(std::sync::Arc::ptr_eq(&store, &shared(data.path())), "one store per data folder");
        let k = |project: Option<&str>, name: &str| PortKey {
            plugin: PluginId("dev.a.b".into()),
            project: project.map(|p| ProjectId(p.into())),
            name: name.into(),
        };
        SecretStore::set(&*store, &k(None, "secret:t"), "app value").unwrap();
        SecretStore::set(&*store, &k(Some("p1"), "secret:t"), "p1 value").unwrap();
        assert_eq!(SecretStore::get(&*store, &k(None, "secret:t")).unwrap().as_deref(), Some("app value"));
        assert_eq!(SecretStore::get(&*store, &k(Some("p1"), "secret:t")).unwrap().as_deref(), Some("p1 value"));
        assert_eq!(SecretStore::get(&*store, &k(None, "oauth:t")).unwrap(), None, "another namespace");
        assert_eq!(SecretStore::get(&*store, &k(None, "t")).unwrap_err().code, ErrorCode::BadParams);
        assert_eq!(SecretStore::state(&*store), agentloft_protocol::SecretState::Ready);
        drop(store);
        fs::remove_file(data.path().join("plugins").join(KEY_FILE)).unwrap();
        let locked = shared(data.path());
        let err = SecretStore::get(&*locked, &k(None, "secret:t")).unwrap_err();
        assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Unavailable, Some("locked")));
        assert_eq!(SecretStore::state(&*locked), agentloft_protocol::SecretState::Locked);
    }
}
