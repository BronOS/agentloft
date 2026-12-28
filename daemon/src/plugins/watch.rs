//! `ctx.files.watch` (ADR 0025): one folder beneath a grant, not its subfolders. The folder is opened through the fence
//! and the watch is set on that open folder, never on a name looked up again: on Linux `inotify` on
//! `/proc/self/fd/N` (the magic link of the held folder; `IN_DONT_FOLLOW` would stop at the link and refuse), one
//! descriptor each on the daemon's one inotify instance (no instance or file descriptor per watch), on macOS
//! FSEvents on the folder's real path, with every event checked against the held folder first.
//!
//! The first signal is `Ready`, once the watch is armed: the SDK lists after it, and since every later event names a
//! child and says what to do with it (list it again, or drop it), the list and the events cannot race. Events are
//! batched over 100 ms. When the kernel's queue fills, or a batch would name more than 1,000 children, the signal is
//! `Overflow`: list again. The watched folder removed or moved away ends the watch with `Gone`. The daemon's own
//! temporary files (`.al-<hex>.tmp`, a write in progress) are not reported.
//!
//! Dropping the [`Watch`] stops it and closes what it holds: a watch never keeps anything else alive.

use std::ffi::OsStr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::Serialize;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use super::fence::{Refusal, RelPath, Root};

/// The longest a change waits to be sent with the ones after it.
pub const BATCH: Duration = Duration::from_millis(100);
/// The most children one batch names; more is `Overflow`.
pub const BATCH_NAMES: usize = 1000;
/// Watched folders a host may hold at once (the handler counts them).
pub const WATCH_MAX: usize = 128;
/// Raw changes waiting for the batcher; more is `Overflow`.
const RAW_QUEUE: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Created,
    Changed,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Event {
    pub kind: Kind,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Signal {
    /// The watch is armed: list now.
    Ready,
    Events(Vec<Event>),
    /// Changes were lost: list again.
    Overflow,
    /// The folder was removed or moved away; nothing more comes.
    Gone,
}

/// A raw change from the platform's source.
#[derive(Debug)]
enum Raw {
    Name(Kind, String),
    Overflow,
    Gone,
}

/// A running watch; dropping it stops it.
pub struct Watch {
    tasks: Vec<JoinHandle<()>>,
    #[cfg(target_os = "linux")]
    _source: linux::Registered,
    /// Held by whatever the watch keeps open (the reader's task, the source's callback); gone once they are.
    #[cfg_attr(not(test), allow(dead_code))]
    held: std::sync::Weak<()>,
    #[cfg(target_os = "macos")]
    _source: notify::RecommendedWatcher,
}

impl Watch {
    /// Whether anything the watch opened is still held (tests).
    #[cfg(test)]
    fn holds(&self) -> std::sync::Weak<()> {
        self.held.clone()
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        for t in &self.tasks {
            t.abort();
        }
    }
}

/// Where raw changes go: a bounded queue, and a flag set when it was full.
#[derive(Clone)]
struct RawSink {
    tx: mpsc::Sender<Raw>,
    lost: Arc<AtomicBool>,
    _held: Arc<()>,
}

impl RawSink {
    fn push(&self, raw: Raw) {
        if self.tx.try_send(raw).is_err() {
            self.lost.store(true, Ordering::SeqCst);
        }
    }

    fn name(&self, kind: Kind, name: &OsStr) {
        // A name that is not UTF-8 cannot be listed either (the listing skips it), and the daemon's own temporary files
        // are a write in progress.
        if let Some(name) = name.to_str()
            && !super::files::own_temp(name)
        {
            self.push(Raw::Name(kind, name.to_string()));
        }
    }
}

/// Starts watching the folder `rel` beneath `root`. Must be called inside the daemon's runtime.
pub fn start(root: &Root, rel: &RelPath) -> Result<(Watch, mpsc::Receiver<Signal>), Refusal> {
    let (raw_tx, raw_rx) = mpsc::channel(RAW_QUEUE);
    let held = Arc::new(());
    let weak = Arc::downgrade(&held);
    let sink = RawSink { tx: raw_tx, lost: Arc::default(), _held: held };
    let (tx, rx) = mpsc::channel(16);
    let lost = sink.lost.clone();
    #[cfg(target_os = "linux")]
    let source = linux::start(root, rel, sink)?;
    #[cfg(target_os = "macos")]
    let source = macos::start(root, rel, sink)?;
    let batcher = tokio::spawn(batch(raw_rx, lost, tx));
    #[cfg(target_os = "linux")]
    let watch = Watch { tasks: vec![batcher], held: weak, _source: source };
    #[cfg(target_os = "macos")]
    let watch = Watch { tasks: vec![batcher], held: weak, _source: source };
    Ok((watch, rx))
}

/// Sends `Ready`, then the raw changes in batches: the first change of a batch waits [`BATCH`] for the ones after it.
/// Within a batch the last word on a name wins, except that a child created then changed stays created.
///
/// The watch's source ends only when the folder is gone or it failed; either way its sink is dropped and `raw` closes,
/// and that always ends the watch with `Gone` (after a last `Overflow` if changes were lost). So a `Gone` the full queue
/// dropped still arrives, and a watch whose source died never sits silent.
async fn batch(mut raw: mpsc::Receiver<Raw>, lost: Arc<AtomicBool>, tx: mpsc::Sender<Signal>) {
    if tx.send(Signal::Ready).await.is_err() {
        return;
    }
    loop {
        let Some(first) = raw.recv().await else {
            if lost.swap(false, Ordering::SeqCst) && tx.send(Signal::Overflow).await.is_err() {
                return;
            }
            let _ = tx.send(Signal::Gone).await;
            return;
        };
        let mut events: Vec<Event> = Vec::new();
        let mut overflow = false;
        let mut gone = false;
        let deadline = tokio::time::Instant::now() + BATCH;
        let mut next = Some(first);
        loop {
            match next.take() {
                Some(Raw::Name(kind, name)) => match events.iter().position(|e| e.name == name) {
                    Some(i) if events[i].kind == Kind::Created && kind == Kind::Changed => {}
                    Some(i) => events[i].kind = kind,
                    None if events.len() < BATCH_NAMES => events.push(Event { kind, name }),
                    None => overflow = true,
                },
                Some(Raw::Overflow) => overflow = true,
                Some(Raw::Gone) => {
                    gone = true;
                    break;
                }
                None => {}
            }
            tokio::select! {
                r = raw.recv() => match r {
                    Some(r) => next = Some(r),
                    None => {
                        gone = true;
                        break;
                    }
                },
                () = tokio::time::sleep_until(deadline) => break,
            }
        }
        overflow |= lost.swap(false, Ordering::SeqCst);
        let signal = if overflow { Signal::Overflow } else { Signal::Events(events) };
        let empty = matches!(&signal, Signal::Events(e) if e.is_empty());
        if !empty && tx.send(signal).await.is_err() {
            return;
        }
        if gone {
            let _ = tx.send(Signal::Gone).await;
            return;
        }
    }
}

#[cfg(target_os = "linux")]
mod linux {
    //! The daemon's one inotify instance: every files watch is a watch descriptor on it, read by one thread of its own,
    //! so watches cost the person no inotify instances or file descriptors (a system may allow only 128 instances per
    //! user, for every program). The same folder watched twice shares its descriptor; the last watch dropped removes it.

    use std::collections::{HashMap, HashSet};
    use std::ffi::{CString, OsStr};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicU64, Ordering};

    use parking_lot::Mutex;

    use super::{Kind, Raw, RawSink};
    use crate::plugins::fence::{Refusal, RelPath, Root};

    const CREATED: u32 = libc::IN_CREATE | libc::IN_MOVED_TO;
    const CHANGED: u32 = libc::IN_MODIFY | libc::IN_CLOSE_WRITE | libc::IN_ATTRIB;
    const REMOVED: u32 = libc::IN_DELETE | libc::IN_MOVED_FROM;
    const GONE: u32 = libc::IN_DELETE_SELF | libc::IN_MOVE_SELF | libc::IN_UNMOUNT | libc::IN_IGNORED;

    struct Shared {
        ino: OwnedFd,
        /// Each watch descriptor's watches, by id.
        watches: Mutex<HashMap<i32, Vec<(u64, RawSink)>>>,
        next: AtomicU64,
    }

    /// The instance, made (with its reader thread) at the first watch; `None` when the system refused it.
    fn shared() -> Option<&'static Shared> {
        static SHARED: OnceLock<Option<Shared>> = OnceLock::new();
        SHARED
            .get_or_init(|| {
                // SAFETY: inotify_init1 takes flags only and returns a new descriptor or -1.
                let ino = unsafe { libc::inotify_init1(libc::IN_CLOEXEC) };
                if ino < 0 {
                    return None;
                }
                // SAFETY: just returned by the kernel, owned by nobody else.
                let ino = unsafe { OwnedFd::from_raw_fd(ino) };
                Some(Shared { ino, watches: Mutex::new(HashMap::new()), next: AtomicU64::new(1) })
            })
            .as_ref()
            .inspect(|sh| {
                static READER: OnceLock<()> = OnceLock::new();
                READER.get_or_init(|| {
                    let sh: &'static Shared = sh;
                    let _ = std::thread::Builder::new().name("files-watch".into()).spawn(move || read(sh));
                });
            })
    }

    /// One watch's place on the instance; dropping it takes the watch off (and the descriptor, when it was the last).
    pub(super) struct Registered {
        wd: i32,
        id: u64,
    }

    #[cfg(test)]
    impl Registered {
        pub(super) fn wd(&self) -> i32 {
            self.wd
        }
    }

    /// The watch descriptors the kernel lists for the instance now.
    #[cfg(test)]
    pub(super) fn live() -> HashSet<i32> {
        let sh = shared().expect("the instance");
        listed(&std::fs::read_to_string(format!("/proc/self/fdinfo/{}", sh.ino.as_raw_fd())).unwrap_or_default())
    }

    impl Drop for Registered {
        fn drop(&mut self) {
            let Some(sh) = shared() else { return };
            let mut map = sh.watches.lock();
            let Some(list) = map.get_mut(&self.wd) else { return };
            list.retain(|(id, _)| *id != self.id);
            if list.is_empty() {
                map.remove(&self.wd);
                // SAFETY: the instance is open; a descriptor the kernel already removed answers EINVAL, harmlessly.
                unsafe { libc::inotify_rm_watch(sh.ino.as_raw_fd(), self.wd) };
            }
        }
    }

    pub(super) fn start(root: &Root, rel: &RelPath, sink: RawSink) -> Result<Registered, Refusal> {
        let sh = shared().ok_or(Refusal::Failed)?;
        let dir = root.open_at(rel, libc::O_PATH | libc::O_DIRECTORY)?.fd;
        let path = CString::new(format!("/proc/self/fd/{}", dir.as_raw_fd())).map_err(|_| Refusal::Failed)?;
        let mask = CREATED | CHANGED | REMOVED | GONE | libc::IN_ONLYDIR | libc::IN_EXCL_UNLINK;
        // Held while the descriptor is added, so the reader cannot see its first event before its watch is listed.
        let mut map = sh.watches.lock();
        // SAFETY: both descriptors are open and `path` is NUL-terminated.
        let wd = unsafe { libc::inotify_add_watch(sh.ino.as_raw_fd(), path.as_ptr(), mask) };
        if wd < 0 {
            return Err(Refusal::from_io(&std::io::Error::last_os_error()));
        }
        let id = sh.next.fetch_add(1, Ordering::Relaxed);
        map.entry(wd).or_default().push((id, sink));
        // The watch holds the folder's inode; holding the folder open as well would put off `IN_DELETE_SELF` until it
        // closed.
        drop(dir);
        Ok(Registered { wd, id })
    }

    /// Tells a descriptor's watches their folder is gone (their sinks, dropped next, close their queues: `Gone` comes
    /// either way). False, for `retain`.
    fn gone(list: &[(u64, RawSink)]) -> bool {
        for (_, sink) in list {
            sink.push(Raw::Gone);
        }
        false
    }

    /// The watch descriptors `/proc/self/fdinfo` lists for an inotify descriptor (`inotify wd:<hex> ...` lines).
    pub(super) fn listed(fdinfo: &str) -> HashSet<i32> {
        fdinfo
            .lines()
            .filter_map(|l| l.strip_prefix("inotify wd:"))
            .filter_map(|rest| i32::from_str_radix(rest.split(' ').next().unwrap_or_default(), 16).ok())
            .collect()
    }

    /// Reads the kernel's events for every watch, for the daemon's life. A watch whose folder is gone is taken off its
    /// list, which ends it with `Gone` (its sink dropped closes its queue). A failed read ends every watch there is
    /// (their events may be lost) and reading goes on, so a watch started later still hears its folder.
    fn read(sh: &'static Shared) {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            // SAFETY: `buf` is valid for its length and the descriptor is open for the daemon's life.
            let n = unsafe { libc::read(sh.ino.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
            if n < 0 {
                if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                for (wd, list) in sh.watches.lock().drain() {
                    gone(&list);
                    // SAFETY: the instance is open; a descriptor the kernel already removed answers EINVAL.
                    unsafe { libc::inotify_rm_watch(sh.ino.as_raw_fd(), wd) };
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
                continue;
            }
            let n = n as usize;
            let mut map = sh.watches.lock();
            let mut at = 0;
            while at + 16 <= n {
                let word = |i: usize| u32::from_ne_bytes(buf[at + i..at + i + 4].try_into().unwrap_or_default());
                let (wd, mask, len) = (word(0) as i32, word(4), word(12) as usize);
                let end = (at + 16 + len).min(n);
                let name = OsStr::from_bytes(buf[at + 16..end].split(|&b| b == 0).next().unwrap_or_default());
                at = end;
                if mask & libc::IN_Q_OVERFLOW != 0 {
                    for (_, sink) in map.values().flatten() {
                        sink.push(Raw::Overflow);
                    }
                    // The kernel dropped events, perhaps a folder's own `IN_DELETE_SELF`/`IN_IGNORED`: a watch the kernel
                    // no longer lists will never hear more, so it ends now.
                    let info = std::fs::read_to_string(format!("/proc/self/fdinfo/{}", sh.ino.as_raw_fd()));
                    if let Ok(info) = info {
                        let live = listed(&info);
                        map.retain(|wd, list| live.contains(wd) || gone(list));
                    }
                } else if mask & GONE != 0 {
                    // A folder moved (or unmounted) keeps its kernel watch: take it off, as a dropped watch would have
                    // (the watch's own drop no longer finds it), before its watches hear `Gone`. `IN_IGNORED` says the
                    // kernel already did.
                    if mask & libc::IN_IGNORED == 0 {
                        // SAFETY: the instance is open; a descriptor the kernel already removed answers EINVAL.
                        unsafe { libc::inotify_rm_watch(sh.ino.as_raw_fd(), wd) };
                    }
                    map.remove(&wd).as_deref().map(gone);
                } else if !name.is_empty()
                    && let Some(list) = map.get(&wd)
                {
                    let kind = if mask & CREATED != 0 {
                        Kind::Created
                    } else if mask & REMOVED != 0 {
                        Kind::Removed
                    } else {
                        Kind::Changed
                    };
                    for (_, sink) in list {
                        sink.name(kind, name);
                    }
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::os::fd::{AsFd, OwnedFd};
    use std::path::{Path, PathBuf};

    use notify::event::{EventKind, ModifyKind};
    use notify::{RecursiveMode, Watcher};

    use super::{Kind, Raw, RawSink};
    use crate::plugins::fence::{self, Refusal, RelPath, Root};

    pub(super) fn start(root: &Root, rel: &RelPath, sink: RawSink) -> Result<notify::RecommendedWatcher, Refusal> {
        let dir = root.open_at(rel, libc::O_RDONLY | libc::O_DIRECTORY)?.fd;
        let path = fence::fd_path(dir.as_fd()).map_err(|e| Refusal::from_io(&e))?;
        let watched = path.clone();
        let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            // Every event is checked against the held folder: the path FSEvents watches must still be that folder.
            if !same_dir(&dir, &watched) {
                sink.push(Raw::Gone);
                return;
            }
            let Ok(event) = event else {
                sink.push(Raw::Overflow);
                return;
            };
            if event.need_rescan() {
                sink.push(Raw::Overflow);
                return;
            }
            for path in &event.paths {
                if path.parent() != Some(watched.as_path()) {
                    continue;
                }
                let Some(name) = path.file_name() else { continue };
                // FSEvents merges flags: what is there now decides.
                let here = std::fs::symlink_metadata(path).is_ok();
                let kind = match (here, event.kind) {
                    (false, _) => Kind::Removed,
                    (true, EventKind::Create(_)) | (true, EventKind::Modify(ModifyKind::Name(_))) => Kind::Created,
                    (true, _) => Kind::Changed,
                };
                sink.name(kind, name);
            }
        })
        .map_err(|_| Refusal::Failed)?;
        watcher.watch(&path, RecursiveMode::NonRecursive).map_err(|_| Refusal::Failed)?;
        Ok(watcher)
    }

    /// Whether `path` still names the folder `dir` holds (same device and inode).
    fn same_dir(dir: &OwnedFd, path: &Path) -> bool {
        use std::os::unix::fs::MetadataExt;
        let held = std::fs::File::from(match dir.try_clone() {
            Ok(fd) => fd,
            Err(_) => return false,
        });
        match (held.metadata(), std::fs::symlink_metadata(PathBuf::from(path))) {
            (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
            _ => false,
        }
    }
}

impl Signal {
    /// The signal as the backend receives it, one `signal` call each: `{ ready: true }`, one `{ change: { name, entry? } }`
    /// per name (read again through the fence now), `{ overflow: true }` (the watch stays open; list again) or
    /// `{ gone: true }` (the last; the watch ends). `dir` is the watched folder beneath `root`.
    pub fn wire(&self, root: &Root, dir: &RelPath) -> Vec<serde_json::Value> {
        use agentloft_protocol::FilesSignal;
        let json = |s: FilesSignal| serde_json::to_value(s).unwrap_or_default();
        match self {
            Signal::Ready => vec![json(FilesSignal::Ready(true))],
            Signal::Events(events) => {
                changes(root, dir, events).into_iter().map(|c| json(FilesSignal::Change(c))).collect()
            }
            Signal::Overflow => vec![json(FilesSignal::Overflow(true))],
            Signal::Gone => vec![json(FilesSignal::Gone(true))],
        }
    }
}

/// One protocol change per name, each read again through the fence now: the entry as it is, or none when the name is
/// gone (or no longer resolves inside the grant). What the kernel said happened only says which names to look at.
pub fn changes(root: &Root, dir: &RelPath, events: &[Event]) -> Vec<agentloft_protocol::FileChange> {
    events
        .iter()
        .map(|e| {
            let entry = RelPath::parse(&e.name)
                .ok()
                .filter(|_| !e.name.contains('/'))
                .and_then(|_| super::files::stat(root, &dir.join(std::ffi::OsStr::new(&e.name))).ok().flatten())
                .map(|s| {
                    let link = (s.link && s.kind != super::files::Kind::Link).then_some(true);
                    agentloft_protocol::FileEntry {
                        name: e.name.clone(),
                        kind: s.kind.into(),
                        size: s.size,
                        mtime: s.mtime,
                        link,
                        ignored: None,
                    }
                });
            agentloft_protocol::FileChange { name: e.name.clone(), entry }
        })
        .collect()
}

#[cfg(test)]
#[path = "watch_tests.rs"]
mod tests;
