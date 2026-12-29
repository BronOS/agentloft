//! Blobs (ADR 0025): bytes above the 1 MiB message cap that travel between a plugin's backend, its pages and other
//! plugins by reference. A blob belongs to the plugin that put it; a plugin it was handed to in a service call, result
//! or event may read it too ([`BlobStore::share`]); nobody else can, and a blob another plugin may not read looks
//! exactly like one that does not exist. Each is a file of the daemon's own (`<data>/plugins/blobs/`, 0600), 64 MiB at
//! most, kept an hour ([`keep_swept`]); a plugin holds at most 256 MiB of them. Blobs do not survive the daemon: the
//! folder is emptied when it stops, and when it starts, for one that was killed.
//!
//! These calls block (they read and write files): callers run them off the async workers.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;

use crate::ports::{Clock, Time};

/// The most one blob holds.
pub const BLOB_MAX: u64 = 64 << 20;
/// The most one plugin's blobs hold together.
pub const PLUGIN_MAX: u64 = 256 << 20;
/// How long a blob is kept after it was put.
pub const KEPT_MS: i64 = 60 * 60 * 1000;

/// How often the ones past it are looked for, for a daemon nobody asks for a blob in the meantime.
const SWEEP_EVERY: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Why a blob was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlobRefusal {
    /// The type is not `type/subtype`.
    BadType,
    /// Above 64 MiB, or not the size it was declared to be.
    TooBig,
    /// The plugin's blobs would hold more than 256 MiB.
    Full,
    Failed,
}

impl BlobRefusal {
    pub fn reason(self) -> &'static str {
        match self {
            BlobRefusal::BadType => "badType",
            BlobRefusal::TooBig => "tooBig",
            BlobRefusal::Full => "full",
            BlobRefusal::Failed => "failed",
        }
    }
}

/// What a put answers: the reference that travels (`BlobRef` on the wire).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stored {
    pub id: String,
    pub size: u32,
    pub kind: String,
}

struct Blob {
    owner: String,
    readers: HashSet<String>,
    size: u64,
    kind: String,
    expires: Time,
}

#[derive(Default)]
struct Inner {
    blobs: HashMap<String, Blob>,
    /// Bytes held or being written, per plugin.
    used: HashMap<String, u64>,
}

/// The daemon's blobs.
pub struct BlobStore {
    dir: PathBuf,
    clock: Arc<dyn Clock>,
    inner: Mutex<Inner>,
}

impl BlobStore {
    /// Opens the blob folder, emptied (a blob does not outlive the daemon that took it).
    pub fn open(dir: &Path, clock: Arc<dyn Clock>) -> io::Result<BlobStore> {
        match fs::remove_dir_all(dir) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        Ok(BlobStore { dir: dir.to_path_buf(), clock, inner: Mutex::new(Inner::default()) })
    }

    /// Stores `size` bytes from `src` as a blob of `plugin`'s. The bytes must be exactly `size` (declared first, so
    /// the caps refuse before anything is written); nothing is kept from a put that fails.
    pub fn put(&self, plugin: &str, kind: &str, size: u64, src: &mut dyn Read) -> Result<Stored, BlobRefusal> {
        let kind = media_type(kind).ok_or(BlobRefusal::BadType)?;
        if size > BLOB_MAX {
            return Err(BlobRefusal::TooBig);
        }
        self.sweep();
        {
            let mut inner = self.inner.lock();
            let used = inner.used.entry(plugin.to_string()).or_default();
            if *used + size > PLUGIN_MAX {
                return Err(BlobRefusal::Full);
            }
            *used += size;
        }
        let id = format!("{:032x}", rand::random::<u128>());
        let path = self.dir.join(&id);
        let written = write_exactly(&path, src, size);
        let mut inner = self.inner.lock();
        if let Err(r) = written {
            let _ = fs::remove_file(&path);
            release(&mut inner, plugin, size);
            return Err(r);
        }
        let expires = Time(self.clock.now().0 + KEPT_MS);
        let blob = Blob { owner: plugin.to_string(), readers: HashSet::new(), size, kind: kind.clone(), expires };
        inner.blobs.insert(id.clone(), blob);
        Ok(Stored { id, size: size as u32, kind })
    }

    /// Opens a blob `plugin` may read (its own, or one shared with it): the file, its size and type. `None` for any
    /// other blob, an unknown id and an expired one alike.
    pub fn open_for(&self, plugin: &str, id: &str) -> Option<(File, u64, String)> {
        self.sweep();
        let inner = self.inner.lock();
        let blob = inner.blobs.get(id)?;
        if blob.owner != plugin && !blob.readers.contains(plugin) {
            return None;
        }
        let file = OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(self.dir.join(id)).ok()?;
        Some((file, blob.size, blob.kind.clone()))
    }

    /// Lets `to` read a blob `from` may read (a reference passed in a service call, result or event). Whether it did.
    pub fn share(&self, id: &str, from: &str, to: &str) -> bool {
        let mut inner = self.inner.lock();
        let Some(blob) = inner.blobs.get_mut(id) else { return false };
        if blob.owner != from && !blob.readers.contains(from) {
            return false;
        }
        blob.readers.insert(to.to_string());
        true
    }

    /// Drops every blob of `plugin`'s and every share with it (uninstall).
    pub fn remove_plugin(&self, plugin: &str) {
        let mut inner = self.inner.lock();
        let gone: Vec<String> =
            inner.blobs.iter().filter(|(_, b)| b.owner == plugin).map(|(id, _)| id.clone()).collect();
        for id in gone {
            if let Some(b) = inner.blobs.remove(&id) {
                let _ = fs::remove_file(self.dir.join(&id));
                release(&mut inner, &b.owner, b.size);
            }
        }
        for b in inner.blobs.values_mut() {
            b.readers.remove(plugin);
        }
    }

    /// Drops the blobs past their hour. A reader that already opened one keeps its file until it closes it.
    pub fn sweep(&self) {
        let now = self.clock.now();
        let mut inner = self.inner.lock();
        let gone: Vec<String> =
            inner.blobs.iter().filter(|(_, b)| b.expires.0 <= now.0).map(|(id, _)| id.clone()).collect();
        for id in gone {
            if let Some(b) = inner.blobs.remove(&id) {
                let _ = fs::remove_file(self.dir.join(&id));
                release(&mut inner, &b.owner, b.size);
            }
        }
    }

    /// Drops every blob.
    pub fn clear(&self) {
        let mut inner = self.inner.lock();
        for (id, b) in std::mem::take(&mut inner.blobs) {
            let _ = fs::remove_file(self.dir.join(&id));
            release(&mut inner, &b.owner, b.size);
        }
    }

    /// Bytes `plugin`'s blobs hold (or are being written).
    pub fn used(&self, plugin: &str) -> u64 {
        self.inner.lock().used.get(plugin).copied().unwrap_or(0)
    }
}

fn release(inner: &mut Inner, plugin: &str, size: u64) {
    if let Some(used) = inner.used.get_mut(plugin) {
        *used = used.saturating_sub(size);
        if *used == 0 {
            inner.used.remove(plugin);
        }
    }
}

/// Writes exactly `size` bytes of `src` to a new file at `path` (0600): fewer or more is refused.
fn write_exactly(path: &Path, src: &mut dyn Read, size: u64) -> Result<(), BlobRefusal> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|_| BlobRefusal::Failed)?;
    let copied = io::copy(&mut src.take(size + 1), &mut file).map_err(|_| BlobRefusal::Failed)?;
    if copied != size {
        return Err(BlobRefusal::TooBig);
    }
    file.flush().map_err(|_| BlobRefusal::Failed)
}

/// A media type as `type/subtype`, both RFC 9110 tokens, lower-cased; `None` for anything else (parameters included:
/// the daemon serves the type as a page's `Content-Type`, so it carries nothing a plugin chose beyond the two words).
pub fn media_type(text: &str) -> Option<String> {
    let token = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&b));
    let (main, sub) = text.split_once('/')?;
    (text.len() <= 127 && token(main) && token(sub)).then(|| text.to_ascii_lowercase())
}

/// The blob store as the runtime's port, in `<data>/plugins/blobs` (emptied now). A folder that cannot be made leaves
/// the port refusing, and the daemon running.
pub fn build(deps: &super::hub::Deps) -> Arc<dyn super::ports::Blobs> {
    let dir = agentloft_protocol::paths::plugin_dirs(&deps.data).blobs;
    match BlobStore::open(&dir, deps.clock.clone()) {
        Ok(store) => Arc::new(store),
        Err(_) => Arc::new(super::fake::NotBuilt),
    }
}

impl super::ports::Blobs for BlobStore {
    fn put_from(
        &self,
        plugin: &agentloft_protocol::PluginId,
        kind: &str,
        size: u64,
        src: &mut dyn Read,
    ) -> Result<agentloft_protocol::BlobRef, agentloft_protocol::WireError> {
        // Expired blobs go first (in `put`): their bytes no longer count against the plugin's 256 MiB.
        let stored = BlobStore::put(self, &plugin.0, kind, size, src).map_err(BlobRefusal::wire)?;
        Ok(agentloft_protocol::BlobRef { id: stored.id, size: stored.size, kind: stored.kind })
    }

    fn open(
        &self,
        plugin: &agentloft_protocol::PluginId,
        blob: &agentloft_protocol::BlobRef,
    ) -> Option<(File, agentloft_protocol::BlobRef)> {
        let (file, size, kind) = self.open_for(&plugin.0, &blob.id)?;
        Some((file, agentloft_protocol::BlobRef { id: blob.id.clone(), size: size as u32, kind }))
    }

    fn share(
        &self,
        blob: &agentloft_protocol::BlobRef,
        from: &agentloft_protocol::PluginId,
        to: &agentloft_protocol::PluginId,
    ) -> bool {
        BlobStore::share(self, &blob.id, &from.0, &to.0)
    }

    fn remove_plugin(&self, plugin: &agentloft_protocol::PluginId) {
        BlobStore::remove_plugin(self, &plugin.0)
    }

    fn sweep(&self) {
        BlobStore::sweep(self)
    }

    fn clear(&self) {
        BlobStore::clear(self)
    }
}

/// Deletes blobs past their hour every ten minutes, for as long as the daemon runs: a mail's pictures are such blobs,
/// and nothing may ask for one after them.
pub async fn keep_swept(blobs: std::sync::Weak<dyn super::ports::Blobs>) {
    loop {
        tokio::time::sleep(SWEEP_EVERY).await;
        let Some(b) = blobs.upgrade() else { return };
        let _ = tokio::task::spawn_blocking(move || b.sweep()).await;
    }
}

impl BlobRefusal {
    /// How a refusal reaches the plugin.
    pub fn wire(self) -> agentloft_protocol::WireError {
        use agentloft_protocol::ErrorCode as C;
        let (code, reason, message) = match self {
            BlobRefusal::BadType => (C::BadParams, "badType", "the type is not type/subtype"),
            BlobRefusal::TooBig => (C::Refused, "tooBig", "not the declared size, or above 64 MiB"),
            BlobRefusal::Full => (C::Limited, "full", "the plugin's blobs hold 256 MiB"),
            BlobRefusal::Failed => (C::Failed, "failed", "the blob could not be kept"),
        };
        agentloft_protocol::WireError::new(code, message).because(reason)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::fake::FixedClock;

    fn store() -> (tempfile::TempDir, BlobStore, Arc<FixedClock>) {
        let tmp = tempfile::Builder::new().prefix("blobs").tempdir().unwrap();
        let clock = Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))));
        let s = BlobStore::open(&tmp.path().join("blobs"), clock.clone()).unwrap();
        (tmp, s, clock)
    }

    fn put(s: &BlobStore, plugin: &str, bytes: &[u8]) -> Result<Stored, BlobRefusal> {
        s.put(plugin, "application/octet-stream", bytes.len() as u64, &mut &bytes[..])
    }

    fn read(s: &BlobStore, plugin: &str, id: &str) -> Option<Vec<u8>> {
        let (mut f, _, _) = s.open_for(plugin, id)?;
        let mut v = Vec::new();
        f.read_to_end(&mut v).unwrap();
        Some(v)
    }

    #[test]
    fn a_blob_is_its_plugins() {
        let (_t, s, _) = store();
        let b = put(&s, "a.one", b"bytes").unwrap();
        assert_eq!(read(&s, "a.one", &b.id).as_deref(), Some(&b"bytes"[..]));
        assert!(s.open_for("b.two", &b.id).is_none(), "another plugin's blob looks like none");
        assert!(s.open_for("a.one", "0123").is_none());
        assert_eq!(b.id.len(), 32);
    }

    #[test]
    fn a_shared_blob_is_readable_by_its_receiver_only() {
        let (_t, s, _) = store();
        let b = put(&s, "gmail", b"attachment").unwrap();
        assert!(!s.share(&b.id, "evil", "evil"), "only someone who may read it can share it");
        assert!(s.share(&b.id, "gmail", "inbox"));
        assert_eq!(read(&s, "inbox", &b.id).as_deref(), Some(&b"attachment"[..]));
        assert!(s.share(&b.id, "inbox", "reviewer"), "a receiver may pass it on");
        assert!(s.open_for("other", &b.id).is_none());
        s.remove_plugin("inbox");
        assert!(s.open_for("inbox", &b.id).is_none(), "an uninstalled receiver loses it");
        s.remove_plugin("gmail");
        assert!(s.open_for("reviewer", &b.id).is_none(), "gone with its owner");
        assert_eq!(s.used("gmail"), 0);
    }

    #[test]
    fn nothing_is_left_at_a_stop() {
        let (t, s, _) = store();
        for plugin in ["a.one", "b.two"] {
            put(&s, plugin, b"bytes").unwrap();
        }
        s.clear();
        assert_eq!(fs::read_dir(t.path().join("blobs")).unwrap().count(), 0);
        assert_eq!((s.used("a.one"), s.used("b.two")), (0, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn the_timer_deletes_the_files_nobody_asks_for() {
        let (t, s, clock) = store();
        put(&s, "a.one", b"bytes").unwrap();
        let store: Arc<dyn crate::plugins::ports::Blobs> = Arc::new(s);
        let files = || fs::read_dir(t.path().join("blobs")).unwrap().count();
        tokio::spawn(keep_swept(Arc::downgrade(&store)));
        tokio::time::sleep(SWEEP_EVERY * 2).await;
        assert_eq!(files(), 1);
        clock.0.lock().unwrap().0 += KEPT_MS;
        while files() > 0 {
            tokio::time::sleep(SWEEP_EVERY).await;
        }
    }

    #[test]
    fn blob_caps() {
        let (_t, s, clock) = store();
        let big = BLOB_MAX + 1;
        assert_eq!(s.put("p", "image/png", big, &mut io::repeat(0)), Err(BlobRefusal::TooBig));
        assert_eq!(s.put("p", "image/png", 10, &mut &[0u8; 9][..]), Err(BlobRefusal::TooBig), "fewer than declared");
        assert_eq!(s.put("p", "image/png", 10, &mut &[0u8; 11][..]), Err(BlobRefusal::TooBig), "more than declared");
        assert_eq!(s.used("p"), 0, "a failed put holds nothing");
        for _ in 0..4 {
            s.put("p", "image/png", BLOB_MAX, &mut io::repeat(1).take(BLOB_MAX)).unwrap();
        }
        assert_eq!(s.used("p"), PLUGIN_MAX);
        assert_eq!(s.put("p", "image/png", 1, &mut &[0u8][..]), Err(BlobRefusal::Full));
        put(&s, "q", b"another plugin has its own room").unwrap();
        *clock.0.lock().unwrap() = Time(1_000 + KEPT_MS);
        put(&s, "p", b"after an hour the old ones are gone").unwrap();
        assert_eq!(s.used("p"), 35);
        assert_eq!(fs::read_dir(&s.dir).unwrap().count(), 1, "their files too");
    }

    /// Through the port, as uninstall calls it: a same-id install afterwards finds nothing, and the bytes are gone.
    #[test]
    fn uninstall_removes_a_plugins_blobs() {
        use super::super::ports::Blobs;
        use agentloft_protocol::PluginId;
        let (_t, s, _) = store();
        let (gmail, inbox) = (PluginId("gmail".into()), PluginId("inbox".into()));
        let own = s.put_from(&gmail, "text/plain", 4, &mut &b"mine"[..]).unwrap();
        let given = s.put_from(&inbox, "text/plain", 5, &mut &b"given"[..]).unwrap();
        assert!(Blobs::share(&s, &given, &inbox, &gmail));
        Blobs::remove_plugin(&s, &gmail);
        assert!(Blobs::open(&s, &gmail, &own).is_none(), "its own: gone");
        assert!(Blobs::open(&s, &gmail, &given).is_none(), "a share with it: dropped");
        assert!(Blobs::open(&s, &inbox, &given).is_some(), "another plugin's blob stays");
        assert_eq!(s.used("gmail"), 0);
        assert_eq!(fs::read_dir(&s.dir).unwrap().count(), 1, "its file deleted");
    }

    #[test]
    fn a_type_is_two_tokens() {
        assert_eq!(media_type("Image/PNG").as_deref(), Some("image/png"));
        assert_eq!(media_type("application/vnd.api+json").as_deref(), Some("application/vnd.api+json"));
        for bad in ["text/html; charset=utf-8", "text", "/x", "x/", "a/b/c", "text/html\r\nSet-Cookie: x", ""] {
            assert_eq!(media_type(bad), None, "{bad:?}");
        }
        let (_t, s, _) = store();
        assert_eq!(s.put("p", "text/html\nX: y", 1, &mut &[0u8][..]), Err(BlobRefusal::BadType));
    }

    #[test]
    fn the_folder_is_emptied_at_start_and_private() {
        let tmp = tempfile::Builder::new().prefix("blobs").tempdir().unwrap();
        let dir = tmp.path().join("blobs");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("left-over"), "x").unwrap();
        let clock = Arc::new(FixedClock(std::sync::Mutex::new(Time(0))));
        let s = BlobStore::open(&dir, clock).unwrap();
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        let b = put(&s, "p", b"x").unwrap();
        assert_eq!(fs::metadata(dir.join(&b.id)).unwrap().permissions().mode() & 0o777, 0o600);
    }
}
