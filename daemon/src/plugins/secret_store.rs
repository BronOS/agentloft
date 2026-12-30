//! The secret store (ADRs 0010, 0017, 0076): plugins' secrets, secret settings and sign-ins, never in the SQLite store, a
//! log or stderr. Every secret is sealed with one 32-byte key (XChaCha20-Poly1305, a fresh nonce each write) in
//! `<data>/plugins/secrets.sealed`, written whole to a temporary file, synced and renamed.
//!
//! **Where the key is, the sealed file's first line says** ([`Place`]): in the key file `<data>/plugins/secrets.key` (0600, created
//! once, never replaced while it is used), or in the system's keychain under an id of its own. So the one rename that puts the
//! sealed file in place also moves the store ([`Secrets::migrate`]), and a keychain that fails never changes the place.
//!
//! **Locked** fails closed: the key missing or refused while the sealed file exists, a key file readable by others or of the
//! wrong length, or a sealed file that does not open. Then every read and write answers [`SecretError::Locked`]; a new
//! key is never made over old secrets. The keychain is read on a thread of its own, since macOS may ask the person first: the
//! store is locked until they answer, and opens then by itself.
//!
//! Each secret has a plugin, a scope (`app` or a project), a namespace and a name. The namespaces keep apart what a
//! plugin asked to keep (`secret:`), its secret settings (`setting:`) and its sign-ins (`oauth:`, which no plugin call
//! reads).

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use tokio::sync::watch;

use super::keychain::{KEY_LEN, Key, Keychain, KeychainError};

/// The key file and the sealed file, in `<data>/plugins/`.
pub const KEY_FILE: &str = "secrets.key";
pub const SEALED_FILE: &str = "secrets.sealed";
/// The sealed file's first line, also bound into the seal: the key is in the key file, or in the keychain under the id that is
/// the second line.
const IN_FILE: &[u8] = b"agentloft-secrets-1\n";
const IN_KEYCHAIN: &[u8] = b"agentloft-secrets-2\n";
const ID_LEN: usize = 32;
/// How long opening waits for the keychain. It answers at once unless macOS asks the person.
const KEYCHAIN_WAIT: Duration = Duration::from_secs(2);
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
    /// The keychain cannot be used here, and why.
    Unusable(String),
    /// Writing failed; the previous secrets stand.
    Failed(String),
}

impl std::fmt::Display for SecretError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SecretError::Locked => write!(f, "the secret store is locked"),
            SecretError::Limited(what) => write!(f, "secret store limit: {what}"),
            SecretError::Unusable(why) => write!(f, "{why}"),
            SecretError::Failed(e) => write!(f, "the secret store could not be written: {e}"),
        }
    }
}

impl std::error::Error for SecretError {}

/// Where the key is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Place {
    File,
    Keychain(String),
}

impl Place {
    fn header(&self) -> Vec<u8> {
        match self {
            Place::File => IN_FILE.to_vec(),
            Place::Keychain(id) => [IN_KEYCHAIN, id.as_bytes(), b"\n"].concat(),
        }
    }

    /// The place a sealed file names; `None` for a file of another kind.
    fn of(sealed: &[u8]) -> Option<Place> {
        if sealed.starts_with(IN_FILE) {
            return Some(Place::File);
        }
        let id = sealed.strip_prefix(IN_KEYCHAIN)?.get(..ID_LEN + 1)?.strip_suffix(b"\n")?;
        let id = std::str::from_utf8(id).ok().filter(|id| id.bytes().all(|b| b.is_ascii_hexdigit()))?;
        Some(Place::Keychain(id.to_string()))
    }
}

/// Why the store is locked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// The keychain has not answered yet: macOS asks the person.
    Asking,
    /// The keychain said no.
    Refused,
    /// The key is gone.
    Missing,
    /// The key does not open the file, or a file is not as agentloft leaves it.
    Damaged,
}

/// How a move ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Went {
    Moved,
    /// The new file is in place, but maybe not after a crash.
    MovedUnsure,
    Stayed,
    /// Which of the two files is there cannot be told.
    Unknown,
}

impl Went {
    /// After a write that failed: what the file on the disk says.
    fn after(on_disk: Option<Place>, was: &Place, place: &Place) -> Went {
        match on_disk {
            Some(at) if at == *place => Went::MovedUnsure,
            Some(at) if at == *was => Went::Stayed,
            _ => Went::Unknown,
        }
    }
}

/// The store.
pub struct Secrets {
    dir: PathBuf,
    keychain: Arc<dyn Keychain>,
    inner: Arc<Mutex<Inner>>,
    /// One migration at a time.
    moving: Mutex<()>,
    changed: watch::Sender<u64>,
}

struct Inner {
    place: Place,
    open: Result<Open, Why>,
}

struct Open {
    /// `None` until the first secret is kept (no key file is made before it is needed).
    key: Option<Key>,
    secrets: BTreeMap<String, String>,
}

impl std::fmt::Debug for Secrets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never the key or a value.
        f.debug_struct("Secrets").field("dir", &self.dir).field("state", &self.state()).finish()
    }
}

impl Secrets {
    /// Opens the store in `dir` (`<data>/plugins`, which must exist). Locked when the files or the keychain say so.
    pub fn open(dir: &Path, keychain: Arc<dyn Keychain>) -> Secrets {
        let (place, open) = read(dir);
        let store = Secrets {
            dir: dir.to_path_buf(),
            keychain,
            inner: Arc::new(Mutex::new(Inner { place, open })),
            moving: Mutex::new(()),
            changed: watch::channel(0).0,
        };
        if let Some(done) = store.ask() {
            let _ = done.recv_timeout(KEYCHAIN_WAIT);
        }
        store
    }

    pub fn state(&self) -> State {
        if self.why().is_none() { State::Ready } else { State::Locked }
    }

    /// Why it is locked; `None` when it is open.
    pub fn why(&self) -> Option<Why> {
        self.inner.lock().expect("secrets lock").open.as_ref().err().copied()
    }

    pub fn place(&self) -> Place {
        self.inner.lock().expect("secrets lock").place.clone()
    }

    /// Changes when the store opens, locks or moves.
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    /// Tries a locked store again. macOS may ask the person; the store opens when they allow it.
    pub fn unlock(&self) {
        // A move under way may wait for the person: the store is open then, and nobody waits here.
        let Ok(_one) = self.moving.try_lock() else { return };
        {
            let mut inner = self.inner.lock().expect("secrets lock");
            if matches!(inner.open, Ok(_) | Err(Why::Asking)) {
                return;
            }
            let (place, open) = read(&self.dir);
            *inner = Inner { place, open };
        }
        self.changed.send_modify(|n| *n += 1);
        self.ask();
    }

    /// Reads the key from the keychain on a thread, when the store waits for it.
    fn ask(&self) -> Option<mpsc::Receiver<()>> {
        let id = match &*self.inner.lock().expect("secrets lock") {
            Inner { place: Place::Keychain(id), open: Err(Why::Asking) } => id.clone(),
            _ => return None,
        };
        let (done, wait) = mpsc::channel();
        let (dir, keychain) = (self.dir.clone(), self.keychain.clone());
        let (inner, changed) = (self.inner.clone(), self.changed.clone());
        std::thread::spawn(move || {
            let open = match keychain.get(&id) {
                Ok(key) => match fs::read(dir.join(SEALED_FILE)).ok().and_then(|bytes| unseal(&key, &bytes)) {
                    Some(secrets) => {
                        // A key file here is left from a move that was cut off: the store no longer uses it.
                        let _ = fs::remove_file(dir.join(KEY_FILE));
                        Ok(Open { key: Some(key), secrets })
                    }
                    None => Err(Why::Damaged),
                },
                Err(KeychainError::Missing) => Err(Why::Missing),
                Err(KeychainError::Refused) => Err(Why::Refused),
                Err(KeychainError::Failed(why)) => {
                    eprintln!("agentloft-daemon: the secret store is locked: {why}");
                    Err(Why::Refused)
                }
            };
            inner.lock().expect("secrets lock").open = open;
            changed.send_modify(|n| *n += 1);
            let _ = done.send(());
        });
        Some(wait)
    }

    /// Deletes the key of a place the store does not use.
    fn forget(&self, place: &Place) {
        match place {
            Place::File => drop(fs::remove_file(self.dir.join(KEY_FILE))),
            Place::Keychain(id) => drop(self.keychain.delete(id)),
        }
    }

    /// Moves the key into the keychain, or back into the key file. The secrets stay, sealed again with a new key, so a copy of
    /// the old one opens nothing that is written from now on. Cut off anywhere, the store is still whole in one of the two places.
    pub fn migrate(&self, to_keychain: bool) -> Result<(), SecretError> {
        let _one = self.moving.lock().expect("secrets move");
        let was = {
            let inner = self.inner.lock().expect("secrets lock");
            inner.open.as_ref().map_err(|_| SecretError::Locked)?;
            inner.place.clone()
        };
        if matches!(was, Place::Keychain(_)) == to_keychain {
            return Ok(());
        }
        let key: Key = rand::random();
        let place = if to_keychain {
            self.keychain.usable().map_err(SecretError::Unusable)?;
            let id: String = rand::random::<[u8; ID_LEN / 2]>().iter().map(|b| format!("{b:02x}")).collect();
            let kept = self.keychain.add(&id, &key).and_then(|()| self.keychain.get(&id));
            if kept.as_ref() != Ok(&key) {
                let _ = self.keychain.delete(&id);
                return Err(SecretError::Failed("the keychain did not keep the key".into()));
            }
            Place::Keychain(id)
        } else {
            write_whole(&self.dir, KEY_FILE, &key)?;
            Place::File
        };
        let went = {
            let mut inner = self.inner.lock().expect("secrets lock");
            let Inner { place: at, open: Ok(open) } = &mut *inner else { return Err(SecretError::Locked) };
            let sealed = seal(&self.dir, &place, &key, &open.secrets);
            let on_disk = || match fs::read(self.dir.join(SEALED_FILE)) {
                Ok(bytes) => Place::of(&bytes),
                // No secret was ever kept: a store with its key in a file.
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(Place::File),
                Err(_) => None,
            };
            let went = match sealed {
                Ok(()) => Went::Moved,
                Err(e) => match Went::after(on_disk(), &was, &place) {
                    // The rename is there: once it is surely on the disk, the old key may go.
                    Went::MovedUnsure if sync_dir(&self.dir).is_ok() => Went::Moved,
                    Went::MovedUnsure => Went::MovedUnsure,
                    Went::Stayed => {
                        drop(inner);
                        self.forget(&place);
                        return Err(e);
                    }
                    _ => {
                        // Nobody knows which key the file needs: both stay, and the store is locked until it can be read.
                        inner.open = Err(Why::Damaged);
                        drop(inner);
                        self.changed.send_modify(|n| *n += 1);
                        return Err(e);
                    }
                },
            };
            open.key = Some(key);
            *at = place;
            went
        };
        // Until the new file is surely on the disk, a crash may bring the old one back, which needs the old key.
        if went == Went::Moved {
            self.forget(&was);
        }
        self.changed.send_modify(|n| *n += 1);
        Ok(())
    }

    pub fn get(&self, key: &SecretKey) -> Result<Option<String>, SecretError> {
        let inner = self.inner.lock().expect("secrets lock");
        let open = inner.open.as_ref().map_err(|_| SecretError::Locked)?;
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
        let open = inner.open.as_ref().map_err(|_| SecretError::Locked)?;
        let prefix = format!("{plugin}\u{0}");
        Ok(open.secrets.keys().filter(|k| k.starts_with(&prefix)).count())
    }

    /// How many of `plugin`'s secrets are sign-ins (`oauth:`), in any scope.
    pub fn count_sign_ins(&self, plugin: &str) -> Result<usize, SecretError> {
        let inner = self.inner.lock().expect("secrets lock");
        let open = inner.open.as_ref().map_err(|_| SecretError::Locked)?;
        let prefix = format!("{plugin}\u{0}");
        let oauth = Namespace::Oauth.as_str();
        // `<plugin>\0<scope>\0<namespace>\0<name>`
        let is_sign_in = |rest: &str| rest.split('\u{0}').nth(1) == Some(oauth);
        Ok(open.secrets.keys().filter(|k| k.strip_prefix(&prefix).is_some_and(is_sign_in)).count())
    }

    /// The names `plugin` keeps in `scope` and `namespace` (never the values).
    pub fn names(&self, plugin: &str, scope: &str, namespace: Namespace) -> Result<Vec<String>, SecretError> {
        let inner = self.inner.lock().expect("secrets lock");
        let open = inner.open.as_ref().map_err(|_| SecretError::Locked)?;
        let prefix = format!("{plugin}\u{0}{scope}\u{0}{}\u{0}", namespace.as_str());
        Ok(open.secrets.keys().filter_map(|k| k.strip_prefix(&prefix)).map(str::to_string).collect())
    }

    /// Applies `f` to a copy, seals the copy to disk, and only then keeps it.
    fn change(
        &self,
        f: impl FnOnce(&mut BTreeMap<String, String>) -> Result<(), SecretError>,
    ) -> Result<(), SecretError> {
        let mut inner = self.inner.lock().expect("secrets lock");
        let Inner { place, open } = &mut *inner;
        let open = open.as_mut().map_err(|_| SecretError::Locked)?;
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
        seal(&self.dir, place, &key, &next)?;
        open.secrets = next;
        Ok(())
    }
}

/// The store as the files leave it: `Asking` when its key is in the keychain.
fn read(dir: &Path) -> (Place, Result<Open, Why>) {
    let sealed = match fs::read(dir.join(SEALED_FILE)) {
        Ok(bytes) => Some(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return (Place::File, Err(Why::Damaged)),
    };
    let place = match sealed.as_deref().map(Place::of) {
        None => Place::File,
        Some(Some(place)) => place,
        Some(None) => return (Place::File, Err(Why::Damaged)),
    };
    if let Place::Keychain(_) = place {
        return (place, Err(Why::Asking));
    }
    let open = match (key_file(dir), sealed) {
        (Err(why), _) => Err(why),
        (Ok(None), Some(_)) => Err(Why::Missing),
        (Ok(key), None) => Ok(Open { key, secrets: BTreeMap::new() }),
        (Ok(Some(key)), Some(bytes)) => {
            unseal(&key, &bytes).map(|secrets| Open { key: Some(key), secrets }).ok_or(Why::Damaged)
        }
    };
    (place, open)
}

fn key_file(dir: &Path) -> Result<Option<Key>, Why> {
    let path = dir.join(KEY_FILE);
    match fs::symlink_metadata(&path) {
        Ok(meta) if !meta.is_file() || meta.permissions().mode() & 0o077 != 0 || meta.len() != KEY_LEN as u64 => {
            Err(Why::Damaged)
        }
        Ok(_) => {
            let bytes = fs::read(&path).map_err(|_| Why::Damaged)?;
            Key::try_from(bytes.as_slice()).map(Some).map_err(|_| Why::Damaged)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(Why::Damaged),
    }
}

fn cipher(key: &Key) -> XChaCha20Poly1305 {
    XChaCha20Poly1305::new(key.into())
}

fn unseal(key: &Key, bytes: &[u8]) -> Option<BTreeMap<String, String>> {
    let header = Place::of(bytes)?.header();
    let rest = bytes.strip_prefix(header.as_slice())?;
    if rest.len() < NONCE_LEN {
        return None;
    }
    let (nonce, sealed) = rest.split_at(NONCE_LEN);
    let plain = cipher(key).decrypt(&XNonce::try_from(nonce).ok()?, Payload { msg: sealed, aad: &header }).ok()?;
    serde_json::from_slice(&plain).ok()
}

fn failed(what: &str, path: &Path, e: std::io::Error) -> SecretError {
    SecretError::Failed(format!("{what} {}: {e}", path.display()))
}

fn make_dir(dir: &Path) -> Result<(), SecretError> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(|e| failed("cannot create", dir, e))
}

/// A new key, in a file created here (never over one that exists).
fn make_key(dir: &Path) -> Result<Key, SecretError> {
    make_dir(dir)?;
    let key: Key = rand::random();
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

fn seal(dir: &Path, place: &Place, key: &Key, secrets: &BTreeMap<String, String>) -> Result<(), SecretError> {
    let header = place.header();
    let plain = serde_json::to_vec(secrets).map_err(|e| SecretError::Failed(e.to_string()))?;
    let nonce: [u8; NONCE_LEN] = rand::random();
    let sealed = cipher(key)
        .encrypt(&XNonce::from(nonce), Payload { msg: &plain, aad: &header })
        .map_err(|_| SecretError::Failed("sealing failed".into()))?;
    write_whole(dir, SEALED_FILE, &[&header, nonce.as_slice(), &sealed].concat())
}

/// Writes a file of the store whole: to a temporary file, synced, then renamed over it.
fn write_whole(dir: &Path, name: &str, bytes: &[u8]) -> Result<(), SecretError> {
    make_dir(dir)?;
    let target = dir.join(name);
    let tmp = dir.join(format!("{name}.tmp"));
    let _ = fs::remove_file(&tmp);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| failed("cannot create", &tmp, e))?;
    if let Err(e) = file.write_all(bytes).and_then(|()| file.sync_all()) {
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
pub fn shared(data: &Path, knobs: &super::knobs::Knobs) -> Arc<Secrets> {
    use std::sync::{OnceLock, Weak};
    static OPEN: OnceLock<Mutex<BTreeMap<PathBuf, Weak<Secrets>>>> = OnceLock::new();
    let dir = data.join("plugins");
    let mut open = OPEN.get_or_init(Default::default).lock().expect("secret stores");
    open.retain(|_, w| w.strong_count() > 0);
    if let Some(store) = open.get(&dir).and_then(Weak::upgrade) {
        return store;
    }
    let store = Arc::new(Secrets::open(&dir, super::keychain::system(knobs.keychain.as_deref())));
    open.insert(dir, Arc::downgrade(&store));
    store
}

/// The secret store port for the hub.
pub fn build(deps: &super::hub::Deps) -> Arc<dyn super::ports::SecretStore> {
    shared(&deps.data, &deps.knobs)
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
        SecretError::Unusable(why) => WireError::new(ErrorCode::Unavailable, why),
        // The message names a path under the data folder and an OS error: never a value.
        SecretError::Failed(why) => WireError::new(ErrorCode::Failed, why),
    }
}

impl super::ports::SecretStore for Secrets {
    fn get(&self, key: &super::ports::SecretKey) -> Result<Option<String>, agentloft_protocol::WireError> {
        Secrets::get(self, &port_key(key)?).map_err(wire)
    }

    fn set(&self, key: &super::ports::SecretKey, value: &str) -> Result<(), agentloft_protocol::WireError> {
        Secrets::set(self, &port_key(key)?, value).map_err(wire)
    }

    fn delete(&self, key: &super::ports::SecretKey) -> Result<(), agentloft_protocol::WireError> {
        Secrets::delete(self, &port_key(key)?).map(|_| ()).map_err(wire)
    }

    fn state(&self) -> agentloft_protocol::SecretState {
        match Secrets::state(self) {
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

    fn file_store(dir: &Path) -> Secrets {
        Secrets::open(dir, Arc::new(super::super::keychain::NoKeychain("none in this test")))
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
        let store = file_store(dir.path());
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
        let store = file_store(dir.path());
        assert_eq!(store.state(), State::Ready);
        assert!(!dir.path().join(KEY_FILE).exists(), "no key before a secret");
        let token = key("dev.a.b", Namespace::Secret, "token");
        store.set(&token, "hunter2-plain-value").unwrap();
        let mode = |f: &str| fs::metadata(dir.path().join(f)).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(KEY_FILE), mode(SEALED_FILE)), (0o600, 0o600));
        let sealed = fs::read(dir.path().join(SEALED_FILE)).unwrap();
        assert!(!String::from_utf8_lossy(&sealed).contains("hunter2"), "sealed, not plain");
        assert!(!String::from_utf8_lossy(&sealed).contains("token"), "names are sealed too");
        let again = file_store(dir.path());
        assert_eq!(again.get(&token).unwrap().as_deref(), Some("hunter2-plain-value"));
        assert!(!format!("{again:?}").contains("hunter2"));
    }

    #[test]
    fn namespaces_and_plugins_are_apart() {
        let dir = folder();
        let store = file_store(dir.path());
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
        file_store(dir.path()).set(&key("dev.a.b", Namespace::Secret, "k"), "v").unwrap();
        let sealed = fs::read(dir.path().join(SEALED_FILE)).unwrap();
        fs::remove_file(dir.path().join(KEY_FILE)).unwrap();
        let store = file_store(dir.path());
        assert_eq!(store.state(), State::Locked);
        assert_eq!(store.get(&key("dev.a.b", Namespace::Secret, "k")), Err(SecretError::Locked));
        assert_eq!(store.set(&key("dev.a.b", Namespace::Secret, "x"), "v"), Err(SecretError::Locked));
        assert!(!dir.path().join(KEY_FILE).exists());
        assert_eq!(fs::read(dir.path().join(SEALED_FILE)).unwrap(), sealed, "the old secrets are untouched");

        // A key others can read.
        let dir = folder();
        file_store(dir.path()).set(&key("dev.a.b", Namespace::Secret, "k"), "v").unwrap();
        fs::set_permissions(dir.path().join(KEY_FILE), fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(file_store(dir.path()).state(), State::Locked);

        // A sealed file that does not open (another key, or damage).
        let dir = folder();
        file_store(dir.path()).set(&key("dev.a.b", Namespace::Secret, "k"), "v").unwrap();
        fs::remove_file(dir.path().join(KEY_FILE)).unwrap();
        let mut f =
            OpenOptions::new().write(true).create_new(true).mode(0o600).open(dir.path().join(KEY_FILE)).unwrap();
        f.write_all(&[7u8; KEY_LEN]).unwrap();
        assert_eq!(file_store(dir.path()).state(), State::Locked);
        let dir = folder();
        file_store(dir.path()).set(&key("dev.a.b", Namespace::Secret, "k"), "v").unwrap();
        let mut bytes = fs::read(dir.path().join(SEALED_FILE)).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 1;
        fs::write(dir.path().join(SEALED_FILE), bytes).unwrap();
        assert_eq!(file_store(dir.path()).state(), State::Locked);
    }

    #[test]
    fn caps_refuse() {
        let dir = folder();
        let store = file_store(dir.path());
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
        let store = shared(data.path(), &Default::default());
        assert!(std::sync::Arc::ptr_eq(&store, &shared(data.path(), &Default::default())), "one store per data folder");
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
        let locked = shared(data.path(), &Default::default());
        let err = SecretStore::get(&*locked, &k(None, "secret:t")).unwrap_err();
        assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Unavailable, Some("locked")));
        assert_eq!(SecretStore::state(&*locked), agentloft_protocol::SecretState::Locked);
    }

    use crate::plugins::keychain::{KEY_LEN, Key, Keychain, KeychainError};
    use std::collections::HashMap;

    /// A keychain in memory. `says`: what it answers a read instead of the key; `wait`: a read waits for it, as for a person.
    #[derive(Default)]
    struct Fake {
        items: Mutex<HashMap<String, Key>>,
        says: Mutex<Option<KeychainError>>,
        wait: Mutex<Option<mpsc::Receiver<()>>>,
        unusable: bool,
    }

    impl Keychain for Fake {
        fn usable(&self) -> Result<(), String> {
            if self.unusable { Err("not signed".into()) } else { Ok(()) }
        }
        fn get(&self, id: &str) -> Result<Key, KeychainError> {
            if let Some(wait) = self.wait.lock().unwrap().take() {
                let _ = wait.recv();
            }
            if let Some(e) = self.says.lock().unwrap().clone() {
                return Err(e);
            }
            self.items.lock().unwrap().get(id).copied().ok_or(KeychainError::Missing)
        }
        fn add(&self, id: &str, key: &Key) -> Result<(), KeychainError> {
            self.items.lock().unwrap().insert(id.into(), *key);
            Ok(())
        }
        fn delete(&self, id: &str) -> Result<(), KeychainError> {
            self.items.lock().unwrap().remove(id).map(|_| ()).ok_or(KeychainError::Missing)
        }
    }

    fn token() -> SecretKey {
        key("dev.a.b", Namespace::Secret, "token")
    }

    /// A store with one secret, its key in `chain`.
    fn moved(dir: &Path, chain: &Arc<Fake>) -> Secrets {
        let store = Secrets::open(dir, chain.clone());
        store.set(&token(), "v").unwrap();
        store.migrate(true).unwrap();
        store
    }

    #[test]
    fn a_move_keeps_every_secret_and_leaves_one_key() {
        let (dir, chain) = (folder(), Arc::new(Fake::default()));
        let file = |name: &str| dir.path().join(name);
        let store = Secrets::open(dir.path(), chain.clone());
        store.set(&token(), "v").unwrap();
        let old_key = fs::read(file(KEY_FILE)).unwrap();
        store.migrate(true).unwrap();
        assert!(!file(KEY_FILE).exists());
        assert_eq!(chain.items.lock().unwrap().len(), 1);
        assert_ne!(chain.items.lock().unwrap().values().next().unwrap().as_slice(), old_key, "a new key");
        // Open as before, written to, and read by the next daemon.
        store.set(&key("dev.a.b", Namespace::Oauth, "x"), "w").unwrap();
        let next = Secrets::open(dir.path(), chain.clone());
        assert_eq!((next.why(), next.count("dev.a.b")), (None, Ok(2)));
        assert_eq!(next.get(&token()).unwrap().as_deref(), Some("v"));
        // And back.
        next.migrate(false).unwrap();
        assert!(chain.items.lock().unwrap().is_empty());
        let back = file_store(dir.path());
        assert_eq!((back.place(), back.count("dev.a.b")), (Place::File, Ok(2)));
        assert_eq!(fs::metadata(file(KEY_FILE)).unwrap().permissions().mode() & 0o777, 0o600);
    }

    /// An empty store moves too: the first secret after it makes no key file.
    #[test]
    fn an_empty_store_moves() {
        let (dir, chain) = (folder(), Arc::new(Fake::default()));
        Secrets::open(dir.path(), chain.clone()).migrate(true).unwrap();
        let store = Secrets::open(dir.path(), chain);
        store.set(&token(), "v").unwrap();
        assert!(!dir.path().join(KEY_FILE).exists());
    }

    /// A keychain that says no, or lost the key, locks the store: nothing is written, and nothing moves to a file. A no can be
    /// asked again.
    #[test]
    fn a_keychain_that_fails_locks_and_never_moves() {
        let (dir, chain) = (folder(), Arc::new(Fake::default()));
        moved(dir.path(), &chain);
        let sealed = fs::read(dir.path().join(SEALED_FILE)).unwrap();
        *chain.says.lock().unwrap() = Some(KeychainError::Refused);
        let store = Secrets::open(dir.path(), chain.clone());
        assert_eq!(store.why(), Some(Why::Refused));
        assert_eq!(store.set(&token(), "x"), Err(SecretError::Locked));
        assert_eq!(store.migrate(false), Err(SecretError::Locked));
        assert!(!dir.path().join(KEY_FILE).exists());
        assert_eq!(fs::read(dir.path().join(SEALED_FILE)).unwrap(), sealed);
        *chain.says.lock().unwrap() = None;
        let mut changes = store.changes();
        store.unlock();
        wait_open(&store);
        assert!(changes.has_changed().unwrap());
        changes.mark_unchanged();
        assert_eq!(store.get(&token()).unwrap().as_deref(), Some("v"));
        chain.items.lock().unwrap().clear();
        assert_eq!(Secrets::open(dir.path(), chain).why(), Some(Why::Missing));
        assert_eq!(file_store(dir.path()).why(), Some(Why::Refused), "a daemon without a keychain");
    }

    fn wait_open(store: &Secrets) {
        for _ in 0..200 {
            if store.why().is_none() {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("still locked: {:?}", store.why());
    }

    /// While macOS asks the person, the daemon goes on with a locked store, which opens by itself once they allow it.
    #[test]
    fn a_question_does_not_hold_the_daemon() {
        let (dir, chain) = (folder(), Arc::new(Fake::default()));
        moved(dir.path(), &chain);
        let (answer, wait) = mpsc::channel();
        *chain.wait.lock().unwrap() = Some(wait);
        let store = Secrets::open(dir.path(), chain.clone());
        assert_eq!(store.why(), Some(Why::Asking));
        store.unlock();
        assert_eq!(store.why(), Some(Why::Asking), "asked once");
        answer.send(()).unwrap();
        wait_open(&store);
    }

    /// A move cut off before the sealed file changed, or right after: the store opens, and the key left over goes.
    #[test]
    fn a_move_cut_off_leaves_a_whole_store() {
        // To the keychain: the item is there, the sealed file is not changed.
        let (dir, chain) = (folder(), Arc::new(Fake::default()));
        Secrets::open(dir.path(), chain.clone()).set(&token(), "v").unwrap();
        chain.add(&"a".repeat(ID_LEN), &[7; KEY_LEN]).unwrap();
        assert_eq!(Secrets::open(dir.path(), chain.clone()).get(&token()).unwrap().as_deref(), Some("v"));
        // The sealed file changed, the key file was not removed; or a move back made its key file and no more.
        moved(dir.path(), &chain);
        write_whole(dir.path(), KEY_FILE, &[9; KEY_LEN]).unwrap();
        let store = Secrets::open(dir.path(), chain);
        assert_eq!(store.get(&token()).unwrap().as_deref(), Some("v"));
        assert!(!dir.path().join(KEY_FILE).exists());
    }

    /// A move that cannot be written, or that the keychain or this build does not take, changes nothing.
    #[test]
    fn a_move_that_fails_changes_nothing() {
        let (dir, chain) = (folder(), Arc::new(Fake::default()));
        let store = Secrets::open(dir.path(), chain.clone());
        store.set(&token(), "v").unwrap();
        *chain.says.lock().unwrap() = Some(KeychainError::Refused);
        assert!(matches!(store.migrate(true), Err(SecretError::Failed(_))));
        *chain.says.lock().unwrap() = None;
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o500)).unwrap();
        assert!(matches!(store.migrate(true), Err(SecretError::Failed(_))));
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        assert!(chain.items.lock().unwrap().is_empty(), "no key is left in the keychain");
        let unsigned = Secrets::open(dir.path(), Arc::new(Fake { unusable: true, ..Fake::default() }));
        assert_eq!(unsigned.migrate(true), Err(SecretError::Unusable("not signed".into())));
        assert_eq!((unsigned.place(), unsigned.get(&token()).unwrap().as_deref()), (Place::File, Some("v")));
        assert_eq!(store.get(&token()).unwrap().as_deref(), Some("v"));
    }

    /// After a failed write no key goes unless the file on the disk says which of the two it needs.
    #[test]
    fn a_failed_write_deletes_no_key_in_doubt() {
        let (was, place) = (Place::File, Place::Keychain("a".repeat(ID_LEN)));
        assert_eq!(Went::after(Some(was.clone()), &was, &place), Went::Stayed);
        assert_eq!(Went::after(Some(place.clone()), &was, &place), Went::MovedUnsure);
        assert_eq!(Went::after(None, &was, &place), Went::Unknown);
        assert_eq!(Went::after(Some(Place::Keychain("b".repeat(ID_LEN))), &was, &place), Went::Unknown);
    }

    /// A move that waits for the person holds nobody who asks to unlock.
    #[test]
    fn unlock_does_not_wait_for_a_move() {
        let (dir, chain) = (folder(), Arc::new(Fake::default()));
        let store = Arc::new(Secrets::open(dir.path(), chain.clone()));
        let (answer, wait) = mpsc::channel();
        *chain.wait.lock().unwrap() = Some(wait);
        let moving = store.clone();
        let done = std::thread::spawn(move || moving.migrate(true));
        while chain.items.lock().unwrap().is_empty() {
            std::thread::yield_now();
        }
        store.unlock();
        assert_eq!(store.why(), None);
        answer.send(()).unwrap();
        done.join().unwrap().unwrap();
    }

    /// The real keychain calls, on a keychain file of the test's own.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_mac_s_keychain_keeps_the_key() {
        use security_framework::os::macos::keychain::CreateOptions;
        let dir = folder();
        let file = dir.path().join("test.keychain");
        CreateOptions::new().password("made-up").create(&file).unwrap();
        let chain = || crate::plugins::keychain::system(Some(&file));
        let store = Secrets::open(dir.path(), chain());
        store.set(&token(), "v").unwrap();
        store.migrate(true).unwrap();
        let next = Secrets::open(dir.path(), chain());
        assert!(matches!(next.place(), Place::Keychain(_)));
        assert_eq!(next.get(&token()).unwrap().as_deref(), Some("v"));
        let Place::Keychain(id) = next.place() else { unreachable!() };
        next.migrate(false).unwrap();
        assert_eq!(chain().get(&id), Err(KeychainError::Missing));
        assert_eq!(file_store(dir.path()).get(&token()).unwrap().as_deref(), Some("v"));
    }

    /// A debug build, so every test, has no keychain but one it names.
    #[test]
    fn a_debug_build_never_uses_the_person_s_keychain() {
        assert!(crate::plugins::keychain::system(None).usable().is_err());
    }
}
