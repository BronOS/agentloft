//! Noticing a change of an open file on the disk (`files.changed`; ADR 0056). A file is followed from the first time a
//! window reads its pane until the pane closes or shows another file; with none open, nothing runs. The folder the file is
//! in is watched, not the file: so a new file renamed over it is noticed as a write into it is. Files in one folder share
//! its watch (`crate::plugins::watch`, which also keeps what it reports to that very folder).
//!
//! A folder further up that is moved, thrown away or swapped for another takes the file along. macOS reports that to the
//! watch of the file's folder; Linux tells only the folder it was in, so there each folder on the way from the project's
//! is watched too, for the one name in it. Each look first checks that what is watched is still what the path leads to.
//!
//! What the watch reports only says when to look. Each look compares the file's mark with the one the windows were last
//! told of, so a report of something else, or of a save already told, is no news. A program that writes many times a
//! second is told of at once, then every [`EVERY`] while it goes on, and once more when it has ended.
//!
//! A save tells of itself, with its number, and the looks wait while one is under way: what a window saved never comes
//! back to it as somebody else's change. The mark has the disk clock's grain: a write that leaves the size as it was
//! within one tick of the save before it (under 5 ms on an older Linux) is not told of, but the next save, which compares
//! the bytes, still refuses to go over it.

use std::collections::HashMap;
use std::fs::File;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use agentloft_protocol::{FileChanged, FileChangedData, FileId, FileInfo};
use tokio::sync::Notify;
use tokio::task::JoinHandle;

use super::Mark;
use super::allowed::Spot;
use crate::plugins::fence::{RelPath, Root, fold};
use crate::plugins::ports::Fence;
use crate::plugins::watch::{self, Signal};
use crate::ports::{Fanout, FilePanes, broadcast};

/// The shortest time between two changes told of one file, saves aside.
pub const EVERY: Duration = Duration::from_millis(500);
/// How often a file is looked for whose folder is gone: nothing can be watched there.
const AWAY: Duration = Duration::from_secs(2);
/// How a folder is opened only to see which one it is: on Linux one that may not be listed can be, as its watch does.
#[cfg(target_os = "linux")]
const LOOK: libc::c_int = libc::O_PATH | libc::O_DIRECTORY;
#[cfg(not(target_os = "linux"))]
const LOOK: libc::c_int = libc::O_RDONLY | libc::O_DIRECTORY;

/// The files followed now.
pub struct Watching(Arc<Inner>);

struct Inner {
    fence: Arc<dyn Fence>,
    panes: Arc<dyn FilePanes>,
    fanout: Arc<dyn Fanout>,
    files: Mutex<HashMap<FileId, Followed>>,
    /// The folders watched, by the folder they are opened through and the path in it.
    folders: Mutex<HashMap<(PathBuf, String), Weak<Folder>>>,
    /// Whether the folders further up are watched as well.
    further_up: bool,
}

/// One file followed. Dropped, its task ends, and with it the watches nobody else needs.
struct Followed {
    generation: u32,
    /// The mark last told of; `None`: no such file.
    told: Option<String>,
    /// Who may read and write it, as it was last seen: what a file that is gone gets when it is made again.
    mode: Option<u32>,
    /// A window read another version than the last one told of: the next look tells of the file whatever it finds.
    behind: bool,
    /// Its saves under way, and all there were.
    saving: u32,
    saves: u64,
    wake: Arc<Notify>,
    task: JoinHandle<()>,
}

impl Drop for Followed {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Which folder it is, whatever leads to it: its device and its number there.
type Id = (u64, u64);

/// A watched folder, and who hears of which name in it.
struct Folder {
    id: Id,
    ears: Mutex<Vec<(u64, String, Arc<Notify>)>>,
    gone: AtomicBool,
    task: Mutex<Option<JoinHandle<()>>>,
}

impl Drop for Folder {
    fn drop(&mut self) {
        // The watch is the task's.
        if let Some(task) = self.task.lock().expect("folder task").take() {
            task.abort();
        }
    }
}

impl Folder {
    /// Which folder `path` leads to now.
    fn id(root: &Root, path: &RelPath) -> Option<Id> {
        let at = File::from(root.open_at(path, LOOK).ok()?.fd).metadata().ok()?;
        Some((at.dev(), at.ino()))
    }

    fn is(&self, id: Id) -> bool {
        self.id == id && !self.gone.load(Ordering::SeqCst)
    }

    fn ears(&self) -> MutexGuard<'_, Vec<(u64, String, Arc<Notify>)>> {
        self.ears.lock().expect("folder ears")
    }

    fn heard(&self, signal: &Signal) {
        for (_, name, wake) in self.ears().iter() {
            let named = match signal {
                Signal::Events(events) => events.iter().any(|e| may_be(name, &e.name)),
                Signal::Ready | Signal::Overflow | Signal::Gone => true,
            };
            if named {
                wake.notify_one();
            }
        }
    }
}

/// Whether two names can be one file's. A disk may take both cases, and more than one spelling of an accent, for the same;
/// a look too many costs little.
fn may_be(a: &str, b: &str) -> bool {
    a == b || fold(a.as_ref()) == fold(b.as_ref()) || !(a.is_ascii() || b.is_ascii())
}

/// A place among a folder's ears, given up when dropped.
struct Ear {
    folder: Arc<Folder>,
    path: String,
    id: u64,
}

impl Drop for Ear {
    fn drop(&mut self) {
        self.folder.ears().retain(|(id, ..)| *id != self.id);
    }
}

/// What a look found: the file's mark, and whether every folder it needs is watched.
struct Glance {
    mark: Option<Mark>,
    watched: bool,
}

impl Inner {
    fn files(&self) -> MutexGuard<'_, HashMap<FileId, Followed>> {
        self.files.lock().expect("followed files")
    }

    fn tell(&self, file: &FileInfo, save: Option<u32>) {
        let FileInfo { id, project, generation, .. } = file;
        let data = FileChangedData { project: project.clone(), file: *id, generation: *generation, save };
        broadcast::<FileChanged>(&*self.fanout, &data);
    }

    /// The names to hear of for the file at `path`: its own, after those of the folders it is in where they count, from
    /// the top down.
    fn way(&self, path: &RelPath) -> Vec<RelPath> {
        let mut way = vec![path.clone()];
        while self.further_up
            && let Some((above, _)) = way.last().and_then(RelPath::split_leaf)
            && !above.is_root()
        {
            way.push(above);
        }
        way.reverse();
        way
    }

    /// Sees to it that `ears` has one for the name at `path`, in the folder that is there now.
    fn hear(&self, root: &Root, folder: &Path, path: &RelPath, wake: &Arc<Notify>, ears: &mut Vec<Ear>) {
        let at = path.display();
        // Before its watch is set: one that takes its place meanwhile has another id, which the next look finds.
        let id = path.split_leaf().and_then(|(parent, _)| Folder::id(root, &parent));
        ears.retain(|e| e.path != at || id.is_some_and(|id| e.folder.is(id)));
        if let Some(id) = id
            && !ears.iter().any(|e| e.path == at)
        {
            ears.extend(self.listen(root, folder, path, id, wake));
        }
    }

    /// An ear for the name at `path` in its folder, `id`, which is watched from here on.
    fn listen(&self, root: &Root, folder: &Path, path: &RelPath, id: Id, wake: &Arc<Notify>) -> Option<Ear> {
        static EARS: AtomicU64 = AtomicU64::new(0);
        let (parent, name) = path.split_leaf()?;
        let (name, key) = (name.to_str()?.to_string(), (folder.to_path_buf(), parent.display()));
        let mut folders = self.folders.lock().expect("watched folders");
        let known = folders.get(&key).and_then(Weak::upgrade).filter(|f| f.is(id));
        let folder = match known {
            Some(folder) => folder,
            None => {
                let (watch, mut signals) = watch::start(root, &parent).ok()?;
                let (ears, gone) = (Mutex::default(), AtomicBool::new(false));
                let made = Arc::new(Folder { id, ears, gone, task: Mutex::default() });
                let to = Arc::downgrade(&made);
                let task = tokio::spawn(async move {
                    let _watch = watch;
                    while let Some(signal) = signals.recv().await {
                        let Some(folder) = to.upgrade() else { return };
                        if signal == Signal::Gone {
                            folder.gone.store(true, Ordering::SeqCst);
                        }
                        folder.heard(&signal);
                    }
                });
                *made.task.lock().expect("folder task") = Some(task);
                folders.retain(|_, f| f.strong_count() > 0);
                folders.insert(key, Arc::downgrade(&made));
                made
            }
        };
        let id = EARS.fetch_add(1, Ordering::Relaxed);
        folder.ears().push((id, name, wake.clone()));
        Some(Ear { folder, path: path.display(), id })
    }

    /// Looks at the file, through the fence, and at what is watched for it: its folder, and where a link has taken its
    /// place, the folder that one leads to as well. Watched first, from the top down, then looked at, so no change falls
    /// between.
    fn glance(&self, spot: &Spot, ears: &mut Vec<Ear>, wake: &Arc<Notify>) -> Glance {
        let nothing = Glance { mark: None, watched: false };
        let Ok(root) = spot.root(&*self.fence) else { return nothing };
        let Ok(rel) = RelPath::parse(&spot.path) else { return nothing };
        let mut need = self.way(&rel);
        for _ in 0..3 {
            ears.retain(|e| need.iter().any(|n| n.display() == e.path));
            for path in &need {
                self.hear(&root, &spot.folder, path, wake, ears);
            }
            let watched = ears.len() == need.len();
            let Ok(at) = root.open_at(&rel, libc::O_RDONLY | libc::O_NONBLOCK) else {
                return Glance { mark: None, watched };
            };
            let real = self.way(&at.real);
            if real.iter().any(|path| !need.contains(path)) {
                need = self.way(&rel);
                need.extend(real.into_iter().filter(|path| !need.contains(path)).collect::<Vec<_>>());
                continue;
            }
            let mark = Mark::of(&File::from(at.fd)).ok();
            return Glance { mark, watched };
        }
        nothing
    }

    /// Takes in what a look found that began after `saves` saves. True when it was told of; `None`: it says nothing,
    /// because a save came in between.
    fn found(&self, file: &FileInfo, saves: u64, mark: Option<Mark>) -> Option<bool> {
        let mut files = self.files();
        let known = files.get_mut(&file.id).filter(|f| f.generation == file.generation)?;
        if known.saving > 0 || known.saves != saves {
            return None;
        }
        known.mode = mark.as_ref().map(|m| m.mode).or(known.mode);
        let mark = mark.map(|m| m.revision);
        let news = std::mem::take(&mut known.behind) || known.told != mark;
        known.told = mark;
        // Under the lock, so a save cannot be told of first and then this older state.
        if news {
            self.tell(file, None);
        }
        Some(news)
    }
}

/// Follows one file until its pane is gone or shows another.
async fn follow(inner: Weak<Inner>, file: FileInfo, spot: Spot, wake: Arc<Notify>) {
    let mut ears = Vec::new();
    loop {
        let Some(me) = inner.upgrade() else { return };
        if me.panes.file(file.id).is_none_or(|now| now.generation != file.generation) {
            // Its place is taken by itself: `sweep` or the next read of the pane.
            return;
        }
        let saves = me.files().get(&file.id).map(|f| f.saves);
        let (look, at, ear) = (me.clone(), spot.clone(), wake.clone());
        let looked = tokio::task::spawn_blocking(move || {
            let mut ears = ears;
            let found = look.glance(&at, &mut ears, &ear);
            (ears, found)
        });
        let Ok((back, found)) = looked.await else { return };
        ears = back;
        let told = saves.and_then(|saves| me.found(&file, saves, found.mark));
        drop(me);
        if told == Some(true) {
            tokio::time::sleep(EVERY).await;
        }
        // A save that got in the way wakes it when it ends.
        if found.watched {
            wake.notified().await;
        } else {
            let _ = tokio::time::timeout(AWAY, wake.notified()).await;
        }
    }
}

impl Watching {
    pub fn new(fence: Arc<dyn Fence>, panes: Arc<dyn FilePanes>, fanout: Arc<dyn Fanout>) -> Watching {
        let further_up = cfg!(target_os = "linux");
        Watching(Arc::new(Inner {
            fence,
            panes,
            fanout,
            files: Mutex::default(),
            folders: Mutex::default(),
            further_up,
        }))
    }

    /// Tells the windows of a change that is not the disk's: a plugin keeps the file itself.
    pub fn says(&self, file: &FileInfo, save: Option<u32>) {
        self.0.tell(file, save);
    }

    /// A window has read `file`, which is at `spot`, with this mark, or found no such file. From here on it hears
    /// of every other one, also of one that came before the folder was watched. On the daemon's runtime.
    pub fn read(&self, file: &FileInfo, spot: &Spot, mark: Option<&Mark>) {
        let mut files = self.0.files();
        // A slow look at the file before: the pane is gone, or its next file is followed already.
        if self.0.panes.file(file.id).is_none_or(|now| now.generation != file.generation) {
            return;
        }
        let (told, mode) = (mark.map(|m| m.revision.clone()), mark.map(|m| m.mode));
        if let Some(known) = files.get_mut(&file.id)
            && known.generation == file.generation
            && !known.task.is_finished()
        {
            known.behind |= known.told != told;
            known.mode = mode.or(known.mode);
            known.wake.notify_one();
            return;
        }
        let wake = Arc::new(Notify::new());
        let task = tokio::spawn(follow(Arc::downgrade(&self.0), file.clone(), spot.clone(), wake.clone()));
        let new = Followed { generation: file.generation, told, mode, behind: false, saving: 0, saves: 0, wake, task };
        files.insert(file.id, new);
    }

    /// agentloft renamed the file or moved it; `file` has the new path, which is at `spot`. It is followed there from now
    /// on, and the windows hear of it: its revision is another one. On the daemon's runtime.
    pub fn moved(&self, file: &FileInfo, spot: Spot) {
        let mut files = self.0.files();
        let Some(known) = files.get_mut(&file.id).filter(|f| f.generation == file.generation) else { return };
        known.behind = true;
        known.task.abort();
        known.task = tokio::spawn(follow(Arc::downgrade(&self.0), file.clone(), spot, known.wake.clone()));
    }

    /// The mode `file` had when it was last seen, if it is followed.
    pub fn mode(&self, file: &FileInfo) -> Option<u32> {
        self.0.files().get(&file.id).filter(|f| f.generation == file.generation)?.mode
    }

    /// A save of `file` begins. Until its end nothing is told of the file.
    pub fn saving(&self, file: &FileInfo) -> Saving<'_> {
        if let Some(f) = self.0.files().get_mut(&file.id).filter(|f| f.generation == file.generation) {
            f.saving += 1;
        }
        Saving { watching: self, file: file.clone() }
    }

    /// Lets go of the files whose panes are gone or show another. Called when a pane closes or changes.
    pub fn sweep(&self) {
        let gone: Vec<Followed> = {
            let mut files = self.0.files();
            let stale = |(id, f): (&FileId, &Followed)| {
                self.0.panes.file(*id).is_none_or(|now| now.generation != f.generation).then_some(*id)
            };
            let stale: Vec<FileId> = files.iter().filter_map(stale).collect();
            stale.iter().filter_map(|id| files.remove(id)).collect()
        };
        drop(gone);
    }

    #[cfg(test)]
    pub fn followed(&self) -> usize {
        self.0.files().len()
    }

    /// How many folders are watched.
    #[cfg(test)]
    pub fn folders(&self) -> usize {
        self.0.folders.lock().unwrap().values().filter(|f| f.strong_count() > 0).count()
    }
}

/// A save under way; dropped, the looks go on.
pub struct Saving<'a> {
    watching: &'a Watching,
    file: FileInfo,
}

impl Saving<'_> {
    /// The file is saved, as number `save`, and has this mark: every window hears of it now. With no mark somebody has
    /// written to it since, and the next look tells of that too.
    pub fn saved(&self, save: u32, mark: Option<String>) {
        let mut files = self.watching.0.files();
        if let Some(f) = files.get_mut(&self.file.id).filter(|f| f.generation == self.file.generation) {
            // The text that was there already: nothing was written.
            if mark.is_some() && f.told == mark {
                return;
            }
            f.behind |= mark.is_none();
            f.told = mark;
        }
        self.watching.0.tell(&self.file, Some(save));
    }
}

impl Drop for Saving<'_> {
    fn drop(&mut self) {
        if let Some(f) = self.watching.0.files().get_mut(&self.file.id)
            && f.generation == self.file.generation
        {
            f.saving = f.saving.saturating_sub(1);
            f.saves += 1;
            f.wake.notify_one();
        }
    }
}

#[cfg(test)]
#[path = "watch_tests.rs"]
mod tests;
