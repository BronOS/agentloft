//! Uploads (ADRs 0014, 0058; design 020, section 8): files a window sends, on their way into a folder of a project, or
//! into a private folder of the daemon's when they were dropped on a terminal ([`super::drops`]).
//!
//! A window begins one on its socket with the names and sizes ([`Uploads::begin`]): that looks at the disk and writes
//! nothing. Then each file gets a token ([`Uploads::file`]) and comes in pieces, in order ([`Uploads::piece`]). They go
//! to a temporary file beside its place, recorded in the store as a save's is, and the last one puts it there. Nothing
//! that is there is ever written over, but for the very file the person said Replace of: any other name that is taken,
//! also one taken a moment ago, gives the new file another name.
//!
//! An upload ends with its connection (the device was removed, the window went away), when the person says so, when its
//! project is gone, and [`IDLE`] after its last piece. Then the files in their places stay, and of the others nothing is
//! left, nor of a folder made for them. Files dropped on a terminal stay all or none: a path is typed, or told to the
//! person, only when all of them are there. All that touches the disk is blocking: off the async workers.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd};
use std::os::unix::fs::FileExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use agentloft_protocol::{
    DROP_FILES_MAX, ErrorCode, PlacedFile, ProjectId, RefusedFile, TakenName, TerminalId, UPLOAD_FILES_MAX,
    UPLOAD_PIECE_MAX, UploadBegun, UploadFile, UploadPiece, WireError,
};
use tokio::sync::Notify;
use tokio::time::Instant;

use super::tokens::{self, Held, Tokens};
use super::unseen;
use crate::auth::front_door::Place;
use crate::files;
use crate::files::save::{DIR, TURNS, as_seen, exchange, forget, in_place, set_mode};
use crate::outbox::Outbox;
use crate::plugins::fence::{Opened, Refusal, RelPath, Root, denied_name, openat};
use crate::plugins::files::{
    Kind, fstat, kind_of, lock, lstat_at, make_dir_at, own_temp, rename_at, rename_new_into, temp_name, unlink_at,
};
use crate::plugins::ignored::is_git;
use crate::plugins::ports::Fence;
use crate::ports::{SaveTemp, SaveTemps};
use crate::router::ConnectionId;

#[path = "copy.rs"]
mod copy;
#[path = "picture.rs"]
mod picture;
pub use picture::Adding;

/// The most bytes of one file.
pub const FILE_BYTES: u64 = 2 << 30;
/// What an upload leaves free on the disk.
pub const KEEP_FREE: u64 = 1 << 30;
/// How long the next piece may take to begin.
pub const IDLE: Duration = Duration::from_secs(60);
/// How long the person may think about taken names.
const ASKING: Duration = Duration::from_secs(30 * 60);
/// How long the paths of dropped files wait for "Paste the path", and the longest that a piece can take: what ends one is its
/// own deadline (`crate::http`).
const HELD: Duration = Duration::from_secs(24 * 60 * 60);
/// Uploads of one connection at once, ended ones that wait for their paste included.
pub const PER_CONNECTION: usize = 16;
/// The most other names tried for a file whose own is taken.
const NAMES_TRIED: u32 = 1000;
/// The longest name a disk takes.
const NAME_BYTES: usize = 255;

/// What an upload is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum For {
    Project(ProjectId),
    Drop(DroppedOn),
}

/// The terminal that files were dropped on, as it was then.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DroppedOn {
    pub terminal: TerminalId,
    pub run: u32,
    /// How often a person had typed there ([`crate::viewers::Live::keyed`]).
    pub keyed: u64,
}

/// The files of a drop that are up.
pub struct Dropped {
    pub on: DroppedOn,
    pub paths: Vec<PathBuf>,
    /// Whether their paths are typed.
    pub typed: Arc<Mutex<bool>>,
}

/// Where an upload goes, and who may still send it.
pub struct Into {
    /// The folder the fence opens: the project's, or the drop's own.
    pub root: PathBuf,
    /// The folder in it, with no link in its path.
    pub folder: RelPath,
    pub what: For,
    /// A plugin that is not agentloft's own asks: it brings nothing that can make something run.
    pub foreign: bool,
    /// Its folders have their very names or none: when something else takes one, it fails ([`Why::Moved`]).
    pub exact: bool,
    /// Asked again at each file and piece.
    pub may: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl Into {
    fn is_drop(&self) -> bool {
        matches!(self.what, For::Drop(_))
    }
}

/// Why a file, or a piece of it, did not go up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Why {
    /// The piece does not begin where the last one ended: here is where.
    At(u64),
    /// More bytes than the file was said to have, or none.
    Size,
    /// The upload is over: nobody is told more.
    Ended,
    NoSpace,
    /// Its folder went away, or is another one now.
    Moved,
    /// Others wrote to the file it was to replace, more than once in that moment.
    Crossed,
    Failed(String),
}

impl Why {
    pub fn wire(self) -> WireError {
        let failed = |message: &str| WireError::new(ErrorCode::Failed, message);
        match self {
            Why::At(_) => failed("the piece begins at another byte").because("offset"),
            Why::Size => WireError::new(ErrorCode::BadParams, "that is not the size the file was said to have"),
            Why::Ended => failed("the upload ended").because("ended"),
            Why::NoSpace => failed("the disk is nearly full: 1 GB of it stays free").because("noSpace"),
            Why::Moved => failed("its folder was moved or deleted meanwhile").because("moved"),
            Why::Crossed => failed("something else wrote to that file at the same moment: upload it again"),
            Why::Failed(why) => failed(&why),
        }
    }
}

impl From<Refusal> for Why {
    fn from(why: Refusal) -> Why {
        match why {
            Refusal::NotFound | Refusal::NotDir | Refusal::Stale => Why::Moved,
            Refusal::Outside | Refusal::Loop => Why::Failed("its folder leads out of the project now".into()),
            Refusal::Failed | Refusal::Exists => Why::Failed("it could not be written".into()),
            why => Why::Failed(why.wire().message),
        }
    }
}

impl From<io::Error> for Why {
    fn from(e: io::Error) -> Why {
        match e.raw_os_error() {
            Some(libc::ENOSPC | libc::EDQUOT) => Why::NoSpace,
            Some(libc::EACCES | libc::EPERM | libc::EROFS) => Why::Failed("agentloft may not write there".into()),
            Some(libc::ENAMETOOLONG) => Why::Failed("its name is too long for this disk".into()),
            _ => Refusal::from_io(&e).into(),
        }
    }
}

/// A file that was there when the upload began: enough to tell whether it still is. A rename changes its `ctime`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Seen {
    id: (u64, u64),
    size: i64,
    modified: (i64, i64),
}

impl Seen {
    // The widths differ between systems.
    #[allow(clippy::unnecessary_cast)]
    fn of(st: &libc::stat) -> Seen {
        Seen {
            id: (st.st_dev as u64, st.st_ino as u64),
            size: st.st_size as i64,
            modified: (st.st_mtime as i64, st.st_mtime_nsec as i64),
        }
    }

    fn at(dir: BorrowedFd, name: &OsStr) -> Option<Seen> {
        lstat_at(dir, name).ok().flatten().as_ref().map(Seen::of)
    }
}

/// The file the person was asked about.
struct Was {
    seen: Seen,
    mode: u32,
    group: libc::gid_t,
}

impl Was {
    fn of(st: &libc::stat) -> Was {
        // `st_mode` is 32 bits on Linux and 16 on macOS.
        #[allow(clippy::unnecessary_cast)]
        let mode = st.st_mode as u32;
        Was { seen: Seen::of(st), mode, group: st.st_gid }
    }

    /// Its permissions for a file of another group, which may do no more than everybody.
    fn for_others(&self) -> u32 {
        self.mode & (0o707 | (self.mode & 0o007) << 3)
    }
}

/// The temporary file of one that comes.
struct Temp {
    record: i64,
    dir: Opened,
    name: OsString,
    file: File,
    received: u64,
    /// The person said Replace, before its first byte: only they read it until it has its place.
    replaces: bool,
    /// As it was when it got its place. Taken back from there, it may have what somebody wrote into it meanwhile.
    placed: Cell<Option<Seen>>,
}

impl Temp {
    /// Beside the file's place, recorded before it is made.
    fn make(temps: &dyn SaveTemps, root: &Root, dir: Opened, mode: u32, replaces: bool) -> Result<Temp, Why> {
        let folder: Option<Vec<&str>> = dir.real.names().iter().map(|n| n.to_str()).collect();
        let name = temp_name();
        let folder = folder.ok_or(Refusal::BadPath)?.join("/");
        let record = SaveTemp { root: root.real().to_path_buf(), folder, name: name.clone(), known: None };
        let record = temps.add_temp(&record).map_err(|_| Why::Failed("it could not be written".into()))?;
        let name = OsString::from(name);
        let flags = libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        match openat(dir.fd.as_fd(), &name, flags, mode as libc::mode_t) {
            Ok(fd) => {
                Ok(Temp { record, dir, name, file: File::from(fd), received: 0, replaces, placed: Cell::new(None) })
            }
            Err(e) => {
                temps.temp_done(record);
                Err(e.into())
            }
        }
    }

    /// Whether `name` in `dir` is this very file.
    fn is(&self, dir: BorrowedFd, name: &OsStr) -> bool {
        let id = |st: &libc::stat| (st.st_dev, st.st_ino);
        let mine = fstat(self.file.as_fd()).ok();
        mine.is_some() && lstat_at(dir, name).ok().flatten().as_ref().map(id) == mine.as_ref().map(id)
    }

    fn seen(&self) -> Option<Seen> {
        fstat(self.file.as_fd()).ok().as_ref().map(Seen::of)
    }

    /// Nobody wrote into it while it had its place.
    fn untouched(&self) -> bool {
        self.placed.get().is_none_or(|then| self.seen() == Some(then))
    }

    fn remove(self, temps: &dyn SaveTemps) {
        let dir = self.dir.fd.as_fd();
        if self.is(dir, &self.name) && self.untouched() {
            return forget(temps, self.record, dir, &self.name);
        }
        // Never a file somebody else has under its name, or wrote to: it stays, without its record.
        temps.temp_done(self.record);
        if !matches!(lstat_at(dir, &self.name), Ok(None)) {
            eprintln!("files.upload: a file that was there during an upload is kept as {}", self.name.display());
        }
    }
}

enum State {
    /// Not a byte came yet.
    New,
    Coming(Temp),
    /// In its place, by its names beneath the root.
    Placed(RelPath),
    /// It failed, or the upload ended before its end.
    Gone,
}

struct Item {
    /// Its folders and its own name, cleaned. Empty: it does not go up.
    names: Vec<String>,
    /// Of a copy: where the daemon reads it.
    from: Option<copy::Source>,
    /// As the window said. Of a copy it is the file's own once that is open.
    size: AtomicU64,
    /// The file that had its name when the upload began.
    seen: Option<Was>,
    replace: AtomicBool,
    state: Mutex<State>,
}

impl Item {
    fn size(&self) -> u64 {
        self.size.load(Ordering::Relaxed)
    }
}

struct Clock {
    began: Instant,
    /// The last piece, or token.
    touched: Option<Instant>,
    /// Pieces that come in, or are being written.
    coming: usize,
    /// All of a drop is there: its paths wait for the person.
    held: bool,
}

struct Upload {
    id: u32,
    connection: ConnectionId,
    into: Into,
    /// A copy: its files come from this computer's disk, and none from a window.
    copies: bool,
    started: AtomicBool,
    items: Vec<Item>,
    /// The names its folders have on the disk, by their paths as they were asked for.
    folders: Mutex<HashMap<String, String>>,
    /// The folders it made.
    made: Mutex<Vec<RelPath>>,
    clock: Mutex<Clock>,
    /// The paths of a drop are in its terminal: they go there once. Held while they are typed.
    typed: Arc<Mutex<bool>>,
    /// It may end sooner than its watch thinks: the person has decided, or it is over.
    sooner: Notify,
    over: AtomicBool,
}

/// The moments of a file's way to its place, for the tests: what others do can come at any of them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    /// The temporary file is there.
    Made,
    /// All its bytes are on the disk.
    Filled,
    /// Its folder is open.
    Folder,
    /// Everything was looked at for the last time.
    Checked,
    /// It is recorded what a crash may leave, and the two are about to change places.
    Ready,
    /// They have.
    Swapped,
    /// What came out is somebody else's, and is about to go back.
    Back,
    Placed,
}

#[derive(Default)]
struct Book {
    last: u32,
    uploads: HashMap<u32, Arc<Upload>>,
}

/// The uploads under way.
pub struct Uploads(Arc<Inner>);

struct Inner {
    fence: Arc<dyn Fence>,
    temps: Arc<dyn SaveTemps>,
    tokens: Tokens<(u32, u32)>,
    book: Mutex<Book>,
    /// Held while a picture is saved ([`Uploads::add_picture`]).
    pictures: Mutex<()>,
    #[cfg(test)]
    room: Mutex<Option<u64>>,
}

fn lock_of<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().expect("uploads lock")
}

impl Uploads {
    pub fn new(fence: Arc<dyn Fence>, temps: Arc<dyn SaveTemps>) -> Uploads {
        Uploads(Arc::new(Inner {
            fence,
            temps,
            tokens: Tokens::at_most(PER_CONNECTION * UPLOAD_FILES_MAX as usize),
            book: Mutex::default(),
            pictures: Mutex::default(),
            #[cfg(test)]
            room: Mutex::default(),
        }))
    }

    /// Looks at what is to come, and takes it on. Blocking, on the daemon's runtime.
    pub fn begin(&self, connection: ConnectionId, into: Into, files: &[UploadFile]) -> Result<UploadBegun, WireError> {
        self.take_on(connection, into, files, None)
    }

    /// `sources`: of a copy, where each file is read, or why it is not.
    fn take_on(
        &self,
        connection: ConnectionId,
        into: Into,
        files: &[UploadFile],
        sources: Option<Vec<Result<copy::Source, String>>>,
    ) -> Result<UploadBegun, WireError> {
        let inner = &self.0;
        let copies = sources.is_some();
        let mut sources = sources.into_iter().flatten();
        let said = |why: &str| match copies {
            true => why.replace("uploads", "is copied").replace("uploaded", "copied"),
            false => why.to_string(),
        };
        if files.is_empty() {
            return Err(WireError::new(ErrorCode::BadParams, "no files"));
        }
        let most = if into.is_drop() { DROP_FILES_MAX } else { UPLOAD_FILES_MAX };
        if files.len() > most as usize {
            let why = format!("at most {most} files go up at once, and these are {}", files.len());
            return Err(WireError::new(ErrorCode::Refused, why).because(Refusal::TooBig.reason()));
        }
        let root = files::root(&*inner.fence, &into.root)?;
        let dir = open_folder(&root, &into).map_err(Why::wire)?;
        let mut refused = Vec::new();
        let mut items: Vec<Item> = (0u32..)
            .zip(files)
            .map(|(n, file)| {
                let size = u64::from(file.size);
                let names = match clean(&file.path, into.foreign) {
                    Ok(_) if size > FILE_BYTES => Err("a file uploads up to 2 GB"),
                    names => names,
                };
                let (from, names) = match sources.next() {
                    Some(Err(why)) => (None, Err(why)),
                    from => (from.and_then(Result::ok), names.map_err(said)),
                };
                let names = names.unwrap_or_else(|why| {
                    refused.push(RefusedFile { file: n, why });
                    Vec::new()
                });
                Item {
                    names,
                    from,
                    size: AtomicU64::new(size),
                    seen: None,
                    replace: AtomicBool::new(false),
                    state: Mutex::new(State::New),
                }
            })
            .collect();
        let all: u64 = items.iter().filter(|i| !i.names.is_empty()).map(Item::size).sum();
        if inner.room(dir.fd.as_fd()).is_some_and(|free| free < all.saturating_add(KEEP_FREE)) {
            return Err(Why::NoSpace.wire());
        }
        let taken = taken(&dir, &mut items).map_err(Why::wire)?;
        let id = {
            let mut book = lock_of(&inner.book);
            if book.uploads.values().filter(|u| u.connection == connection).count() >= PER_CONNECTION {
                let why = "that many uploads are under way already: try again when one is done";
                return Err(WireError::new(ErrorCode::Limited, why));
            }
            book.last = book.last.wrapping_add(1);
            let id = book.last;
            book.uploads.insert(id, Arc::new(Upload::new(id, connection, into, copies, items)));
            id
        };
        tokio::spawn(Inner::watch(Arc::downgrade(inner), id));
        Ok(UploadBegun { upload: id, taken, refused })
    }

    fn mine(&self, connection: ConnectionId, id: u32) -> Option<Arc<Upload>> {
        lock_of(&self.0.book).uploads.get(&id).filter(|u| u.connection == connection).cloned()
    }

    /// A token for one file of an upload of this connection.
    pub fn file(
        &self,
        connection: ConnectionId,
        outbox: &Outbox,
        id: u32,
        file: u32,
        replace: bool,
    ) -> Result<String, WireError> {
        let upload = self.mine(connection, id).filter(|u| u.goes_on()).ok_or_else(|| Why::Ended.wire())?;
        let item = upload.items.get(file as usize).filter(|i| !i.names.is_empty() && !upload.copies);
        let item = item.ok_or_else(|| WireError::new(ErrorCode::BadParams, "no such file in this upload"))?;
        item.replace.store(replace, Ordering::Relaxed);
        lock_of(&upload.clock).touched = Some(Instant::now());
        upload.sooner.notify_one();
        self.0.tokens.mint(connection, outbox, (id, file), Instant::now())
    }

    /// What a token brought from `place` is for; it stays good for the next piece.
    pub fn held(&self, token: &str, place: Place) -> Option<Held<(u32, u32)>> {
        self.0.tokens.again(token, place, Instant::now())
    }

    /// As [`Uploads::held`], for a piece that begins to come in. While it does, however slowly, the upload does not end for
    /// want of a piece, and its minute, and the token's, begin anew when that piece is over, taken in or not.
    pub fn coming(&self, token: &str, place: Place) -> Option<(Held<(u32, u32)>, Arriving)> {
        let held = self.held(token, place)?;
        let coming = Coming::new(&self.mine(held.connection, held.of.0)?);
        self.0.tokens.good_until(token, Instant::now() + HELD);
        let arriving = Arriving { uploads: self.0.clone(), token: token.into(), _coming: coming };
        Some((held, arriving))
    }

    /// Takes in one piece, from the byte `at` on. Blocking.
    pub fn piece(&self, held: &Held<(u32, u32)>, at: u64, bytes: &[u8]) -> Result<UploadPiece, Why> {
        self.piece_by(held, at, bytes, &mut |_| {})
    }

    fn piece_by(
        &self,
        held: &Held<(u32, u32)>,
        at: u64,
        bytes: &[u8],
        step: &mut dyn FnMut(Step),
    ) -> Result<UploadPiece, Why> {
        let (id, file) = held.of;
        let upload = self.mine(held.connection, id).ok_or(Why::Ended)?;
        let item = upload.items.get(file as usize).ok_or(Why::Ended)?;
        let _coming = Coming::new(&upload);
        let done = self.0.take_in(&upload, item, &held.outbox, at, bytes, step);
        if upload.into.is_drop() && upload.all_there() {
            lock_of(&upload.clock).held = true;
        }
        done
    }

    /// The connection ends an upload of its own, or it is done with it: which files are in their places. `discard`: those of
    /// a drop are not to stay. Blocking.
    pub fn end(&self, connection: ConnectionId, id: u32, discard: bool) -> Vec<PlacedFile> {
        self.mine(connection, id).map(|_| self.0.end(id, discard)).unwrap_or_default()
    }

    /// Ends each upload `which` says so of, off the async workers.
    fn end_all(&self, which: impl Fn(&Upload) -> bool) {
        let ids: Vec<u32> = lock_of(&self.0.book).uploads.values().filter(|u| which(u)).map(|u| u.id).collect();
        for id in ids {
            // At once: no piece is taken in any more.
            if let Some(upload) = lock_of(&self.0.book).uploads.get(&id) {
                upload.over.store(true, Ordering::Release);
            }
            let inner = self.0.clone();
            match tokio::runtime::Handle::try_current() {
                Ok(rt) => drop(rt.spawn_blocking(move || inner.end(id, false))),
                Err(_) => drop(inner.end(id, false)),
            }
        }
    }

    pub fn disconnected(&self, connection: ConnectionId) {
        self.0.tokens.forget(connection);
        self.end_all(|u| u.connection == connection);
    }

    /// `project` is gone.
    pub fn taken_back(&self, project: &ProjectId) {
        self.end_all(|u| matches!(&u.into.what, For::Project(of) if of == project));
    }

    /// The files of a drop, once all of them are there: whole paths, a folder once for all in it. None before that: a line
    /// with a path missing would be read as the whole.
    pub fn dropped(&self, connection: ConnectionId, id: u32) -> Option<Dropped> {
        let upload = self.mine(connection, id)?;
        let For::Drop(on) = upload.into.what else { return None };
        let typed = upload.typed.clone();
        if !upload.all_there() {
            return Some(Dropped { on, paths: Vec::new(), typed });
        }
        let mut seen = HashSet::new();
        let first = |item: &Item| match &*lock_of(&item.state) {
            State::Placed(at) => at.names().get(upload.into.folder.names().len()).cloned(),
            _ => None,
        };
        let names = upload.items.iter().filter_map(first).filter(|name| seen.insert(name.clone()));
        let paths = names.map(|name| upload.into.root.join(name)).collect();
        Some(Dropped { on, paths, typed })
    }

    #[cfg(test)]
    pub fn count(&self) -> usize {
        lock_of(&self.0.book).uploads.len()
    }

    /// For the tests: a panic while a picture is saved.
    #[cfg(test)]
    pub fn panic_at_a_picture(&self) {
        let inner = self.0.clone();
        let panics = std::thread::spawn(move || {
            let _alone = inner.pictures.lock();
            panic!("while a picture is saved");
        });
        assert!(panics.join().is_err() && self.0.pictures.is_poisoned());
    }

    /// For the tests: what the disk has free.
    #[cfg(test)]
    pub fn set_room(&self, free: u64) {
        *lock_of(&self.0.room) = Some(free);
    }
}

/// A piece of an upload on its way.
struct Coming(Arc<Upload>);

impl Coming {
    fn new(upload: &Arc<Upload>) -> Coming {
        lock_of(&upload.clock).coming += 1;
        Coming(upload.clone())
    }
}

impl Drop for Coming {
    fn drop(&mut self) {
        let mut clock = lock_of(&self.0.clock);
        clock.coming -= 1;
        clock.touched = Some(Instant::now());
    }
}

/// A piece that comes in with its token ([`Uploads::coming`]).
pub struct Arriving {
    uploads: Arc<Inner>,
    token: String,
    _coming: Coming,
}

impl Drop for Arriving {
    fn drop(&mut self) {
        self.uploads.tokens.good_until(&self.token, Instant::now() + tokens::TTL);
    }
}

impl Upload {
    fn new(id: u32, connection: ConnectionId, into: Into, copies: bool, items: Vec<Item>) -> Upload {
        Upload {
            id,
            connection,
            into,
            copies,
            started: AtomicBool::new(false),
            items,
            folders: Mutex::default(),
            made: Mutex::default(),
            clock: Mutex::new(Clock { began: Instant::now(), touched: None, coming: 0, held: false }),
            typed: Arc::default(),
            sooner: Notify::new(),
            over: AtomicBool::new(false),
        }
    }

    fn goes_on(&self) -> bool {
        !self.over.load(Ordering::Acquire) && (self.into.may)()
    }

    /// Every one of its files is in its place.
    fn all_there(&self) -> bool {
        self.items.iter().all(|item| matches!(&*lock_of(&item.state), State::Placed(_)))
    }

    /// When it ends if nothing more comes.
    fn ends_at(&self) -> Instant {
        let clock = lock_of(&self.clock);
        match clock.touched {
            _ if clock.held => clock.began + HELD,
            _ if clock.coming > 0 => Instant::now() + IDLE,
            Some(touched) => touched + IDLE,
            None => clock.began + ASKING,
        }
    }
}

impl Inner {
    /// Bytes free on the disk `dir` is on, for a person who is not its administrator. `None`: it does not say.
    fn room(&self, dir: BorrowedFd) -> Option<u64> {
        #[cfg(test)]
        if let Some(free) = *lock_of(&self.room) {
            return Some(free);
        }
        // SAFETY: a valid descriptor, and a struct the call fills.
        let st = unsafe {
            let mut st: libc::statvfs = std::mem::zeroed();
            if libc::fstatvfs(dir.as_raw_fd(), &mut st) != 0 {
                return None;
            }
            st
        };
        // The widths differ between systems.
        #[allow(clippy::unnecessary_cast)]
        Some((st.f_bavail as u64).saturating_mul(st.f_frsize as u64))
    }

    /// Ends the upload `id` once nothing came for it for too long.
    async fn watch(inner: Weak<Inner>, id: u32) {
        loop {
            let found = inner.upgrade().and_then(|i| lock_of(&i.book).uploads.get(&id).cloned());
            let Some(upload) = found else { return };
            let ends = upload.ends_at();
            if ends > Instant::now() {
                tokio::select! {
                    () = tokio::time::sleep_until(ends) => {}
                    () = upload.sooner.notified() => {}
                }
                continue;
            }
            if let Some(inner) = inner.upgrade() {
                let _ = tokio::task::spawn_blocking(move || inner.end(id, false)).await;
            }
            return;
        }
    }

    fn end(&self, id: u32, discard: bool) -> Vec<PlacedFile> {
        let Some(upload) = lock_of(&self.book).uploads.remove(&id) else { return Vec::new() };
        upload.sooner.notify_one();
        self.tokens.end(|(of, _)| *of == id);
        self.settle(&upload, discard)
    }

    /// Ends an upload that is in the book no more. Nothing of what is not in its place is left when it answers, and
    /// what is stays, but for a drop that is not whole, or that the person gave up (`discard`).
    fn settle(&self, upload: &Upload, discard: bool) -> Vec<PlacedFile> {
        upload.over.store(true, Ordering::Release);
        let mut there = Vec::new();
        for (file, item) in (0u32..).zip(&upload.items) {
            // A piece being written is over first.
            let mut state = lock_of(&item.state);
            if let State::Placed(real) = &*state {
                there.push(PlacedFile { file, path: path_of(upload, real) });
            } else if let State::Coming(temp) = std::mem::replace(&mut *state, State::Gone) {
                temp.remove(&*self.temps);
            }
        }
        if upload.into.is_drop() {
            if !discard && there.len() == upload.items.len() {
                return there;
            }
            // Its own folder, with all that is in it.
            let _ = std::fs::remove_dir_all(&upload.into.root);
            return Vec::new();
        }
        // The folders made for them, the deepest first: one that holds something stays.
        let made = std::mem::take(&mut *lock_of(&upload.made));
        if made.is_empty() {
            return there;
        }
        let Ok(root) = files::root(&*self.fence, &upload.into.root) else { return there };
        for real in made.iter().rev() {
            if let Some((folder, leaf)) = real.split_leaf()
                && let Ok(dir) = root.open_at(&folder, DIR)
                && dir.real == folder
            {
                let _ = unlink_at(dir.fd.as_fd(), leaf, true);
            }
        }
        there
    }

    fn take_in(
        &self,
        upload: &Upload,
        item: &Item,
        outbox: &Outbox,
        at: u64,
        bytes: &[u8],
        step: &mut dyn FnMut(Step),
    ) -> Result<UploadPiece, Why> {
        let mut state = lock_of(&item.state);
        if !upload.goes_on() || outbox.is_closed() {
            return Err(Why::Ended);
        }
        let received = match &*state {
            State::New => 0,
            State::Coming(temp) => temp.received,
            // Its last piece came again: the answer to it was lost.
            State::Placed(real) => return Ok(placed(upload, item, real)),
            State::Gone => return Err(Why::Ended),
        };
        if at != received {
            return Err(Why::At(received));
        }
        let size = bytes.len() as u64;
        if received + size > item.size() || (size == 0 && item.size() > 0) || size > u64::from(UPLOAD_PIECE_MAX) {
            return Err(Why::Size);
        }
        // From here on, what fails is the end of this file: nothing of it is left.
        let temp = match std::mem::replace(&mut *state, State::Gone) {
            State::Coming(temp) => temp,
            _ => {
                let root = files::root(&*self.fence, &upload.into.root).map_err(|e| Why::Failed(e.message))?;
                let dir = upload.down(&root, item, false)?;
                if !in_place(&root, &dir) {
                    return Err(Why::Moved);
                }
                let replaces = item.seen.is_some() && item.replace.load(Ordering::Relaxed);
                let mode = match &item.from {
                    _ if replaces || upload.into.is_drop() => 0o600,
                    Some(from) => from.mode(),
                    None => 0o666,
                };
                let temp = Temp::make(&*self.temps, &root, dir, mode, replaces)?;
                if let Some(from) = item.from.as_ref().filter(|_| !replaces)
                    && let Err(e) = from.keep_group(&temp.file)
                {
                    temp.remove(&*self.temps);
                    return Err(e.into());
                }
                temp
            }
        };
        step(Step::Made);
        *state = match self.on(upload, item, temp, bytes, step) {
            Ok(state) => state,
            Err((why, temp)) => {
                if let Some(temp) = temp {
                    temp.remove(&*self.temps);
                }
                return Err(why);
            }
        };
        match &*state {
            State::Placed(real) => Ok(placed(upload, item, real)),
            State::Coming(temp) => {
                Ok(UploadPiece { received: u32::try_from(temp.received).unwrap_or(u32::MAX), path: None })
            }
            State::New | State::Gone => Err(Why::Ended),
        }
    }

    /// Writes a piece, and after the last one puts the file in its place. With an error the temporary file, unless its
    /// record is settled already.
    fn on(
        &self,
        upload: &Upload,
        item: &Item,
        mut temp: Temp,
        bytes: &[u8],
        step: &mut dyn FnMut(Step),
    ) -> Result<State, (Why, Option<Box<Temp>>)> {
        let size = bytes.len() as u64;
        if self.room(temp.dir.fd.as_fd()).is_some_and(|free| free < size.saturating_add(KEEP_FREE)) {
            return Err((Why::NoSpace, Some(Box::new(temp))));
        }
        if let Err(e) = temp.file.write_all_at(bytes, temp.received) {
            return Err((e.into(), Some(Box::new(temp))));
        }
        temp.received += size;
        if temp.received < item.size() {
            return Ok(State::Coming(temp));
        }
        let replaces = item.seen.is_some() && item.replace.load(Ordering::Relaxed);
        let marked = item.from.as_ref().map_or(Ok(()), |from| from.finish(&temp.file));
        let whole = marked.and_then(|()| match item.from.is_some() && !replaces {
            true => Ok(copy::settle(&temp.file)?),
            false => Ok(temp.file.sync_all()?),
        });
        if let Err(why) = whole {
            return Err((why, Some(Box::new(temp))));
        }
        step(Step::Filled);
        match self.place(upload, item, &temp, step) {
            Ok(real) => {
                // Under the temporary name there is nothing now, or the file that was replaced.
                forget(&*self.temps, temp.record, temp.dir.fd.as_fd(), &temp.name);
                Ok(State::Placed(real))
            }
            Err(why) => Err((why, Some(Box::new(temp)))),
        }
    }

    /// Puts a whole file in its place: over the file the person said Replace of, if it is still that one, else under a
    /// name that is free. Everything is looked at again: the folder it goes to may be another by now, or lead elsewhere.
    fn place(&self, upload: &Upload, item: &Item, temp: &Temp, step: &mut dyn FnMut(Step)) -> Result<RelPath, Why> {
        let root = files::root(&*self.fence, &upload.into.root).map_err(|e| Why::Failed(e.message))?;
        let dir = upload.down(&root, item, true)?;
        step(Step::Folder);
        let leaf = OsStr::new(item.names.last().ok_or(Why::Ended)?);
        let real = dir.real.join(leaf);
        root.refuse_never(&real)?;
        let _guard = lock(&root, &real);
        let stands = |at: &Opened| in_place(&root, at);
        if !stands(&dir) || !stands(&temp.dir) || !temp.is(temp.dir.fd.as_fd(), &temp.name) {
            return Err(Why::Moved);
        }
        if !upload.goes_on() {
            return Err(Why::Ended);
        }
        step(Step::Checked);
        let to = dir.fd.as_fd();
        temp.placed.set(temp.seen());
        let replaced = match item.seen.as_ref().filter(|_| temp.replaces) {
            Some(was) => replace(&*self.temps, temp, &dir, leaf, was, item.from.is_some(), step)?,
            None => false,
        };
        if let Some(from) = item.from.as_ref().filter(|_| temp.replaces && !replaced) {
            // It takes nobody's place, so it is what it was copied from, and not what it was meant for.
            from.like_own(&temp.file)?;
        }
        let name = if replaced { leaf.to_os_string() } else { new_name(temp, to, leaf)? };
        step(Step::Placed);
        if !stands(&dir) {
            // The folder was moved away in that moment, perhaps out of the project: the new file does not stay in it.
            let from = temp.dir.fd.as_fd();
            let back = || match replaced {
                true => matches!(exchange(from, &temp.name, leaf), Ok(true)),
                false => rename_new_into(to, &name, from, &temp.name).is_ok(),
            };
            if temp.is(to, &name) && !back() && !replaced && temp.untouched() {
                let _ = unlink_at(to, &name, false);
            }
            return Err(Why::Moved);
        }
        if (item.from.is_none() || replaced)
            && let Ok(dir) = to.try_clone_to_owned()
        {
            // So a power cut does not take back what was said to be there.
            let _ = File::from(dir).sync_all();
        }
        Ok(dir.real.join(&name))
    }
}

/// Takes the place of the file `was` at `leaf`, and its permissions; that one is under the temporary name then. False:
/// another one is there by now, or none, and nothing was changed there. The two change places in one step, so what somebody
/// writes there in this very moment comes out, and goes back.
///
/// `copy`: under another name it is as its source, which may be private while `was` is not. So it is its owner's alone until
/// it has the place, and gets the permissions of `was` only there.
fn replace(
    temps: &dyn SaveTemps,
    temp: &Temp,
    dir: &Opened,
    leaf: &OsStr,
    was: &Was,
    copy: bool,
    step: &mut dyn FnMut(Step),
) -> Result<bool, Why> {
    let (from, to, seen) = (temp.dir.fd.as_fd(), dir.fd.as_fd(), was.seen);
    let old = lstat_at(to, leaf).ok().flatten().filter(|st| Seen::of(st) == seen && temp.dir.real == dir.real);
    let Some(old) = old else {
        // Under another name an upload is no more open than the file it was meant for.
        if !copy {
            like(&temp.file, was)?;
        }
        return Ok(false);
    };
    let old_one = Was::of(&old);
    if !copy {
        like(&temp.file, &old_one)?;
    }
    let took = || {
        // Should this fail, it stays its owner's alone: it has the place already.
        if copy && let Err(why) = like(&temp.file, &old_one) {
            eprintln!("files.copy: a file keeps no permissions of the one it replaced: {}", why.wire().message);
        }
        Ok(true)
    };
    let new = fstat(temp.file.as_fd())?;
    // From here on the temporary name may hold somebody's file: after a crash it goes only when it is one of these two.
    let known = [as_seen(&new), as_seen(&old)];
    temps.temp_ready(temp.record, &known).map_err(|_| Why::Failed("it could not be written".into()))?;
    step(Step::Ready);
    match exchange(from, &temp.name, leaf) {
        Ok(true) => {}
        // This disk has no such step: a plain rename, a few microseconds after the last look.
        Ok(false) => {
            rename_at(from, &temp.name, to, leaf, false)?;
            return took();
        }
        Err(e) if e.raw_os_error() == Some(libc::ENOENT) => return Ok(false),
        Err(e) => return Err(e.into()),
    }
    step(Step::Swapped);
    if Seen::at(from, &temp.name) == Some(seen) {
        return took();
    }
    put_back(temp, to, leaf, Seen::of(&new), step)
}

/// Somebody else's file came out in the exchange, and goes back. False: what is under the temporary name is the upload
/// again, as it was sent. Else others wrote to the name once more, or took it away, while the upload had it: what they
/// left there last has the name, what came out before it gets one like it, and the upload is over.
fn put_back(temp: &Temp, to: BorrowedFd, leaf: &OsStr, ours: Seen, step: &mut dyn FnMut(Step)) -> Result<bool, Why> {
    let from = temp.dir.fd.as_fd();
    // What was last put at the name. When it comes out as it went in, nobody wrote after what has just gone back.
    let mut put = Some(ours);
    for _ in 0..TURNS {
        let theirs = Seen::at(from, &temp.name);
        step(Step::Back);
        if !matches!(exchange(from, &temp.name, leaf), Ok(true)) {
            break;
        }
        let out = Seen::at(from, &temp.name);
        if out.is_some() && out == put {
            if out == Some(ours) {
                return Ok(false);
            }
            break;
        }
        put = theirs;
    }
    new_name(temp, to, leaf)?;
    Err(Why::Crossed)
}

/// Gives the new file the group and the permissions of the one it replaces, never set-id. A group this user is not in
/// cannot be kept: the one it has instead may do no more than everybody.
fn like(file: &File, was: &Was) -> Result<(), Why> {
    let kept = fstat(file.as_fd())?.st_gid == was.group
        // SAFETY: a valid descriptor; -1 leaves the owner as it is.
        || unsafe { libc::fchown(file.as_raw_fd(), libc::uid_t::MAX, was.group) } == 0;
    Ok(set_mode(file, if kept { was.mode } else { was.for_others() })?)
}

fn placed(upload: &Upload, item: &Item, real: &RelPath) -> UploadPiece {
    UploadPiece { received: u32::try_from(item.size()).unwrap_or(u32::MAX), path: Some(path_of(upload, real)) }
}

/// Where a file in its place is, as the window is told.
fn path_of(upload: &Upload, real: &RelPath) -> String {
    match upload.into.what {
        For::Project(_) => real.display(),
        For::Drop(_) => real.names().iter().fold(upload.into.root.clone(), |p, n| p.join(n)).display().to_string(),
    }
}

/// The upload's folder, still the one it was asked for: no link took its place.
fn open_folder(root: &Root, into: &Into) -> Result<Opened, Why> {
    let dir = root.open_at(&into.folder, DIR)?;
    if dir.real != into.folder { Err(Why::Moved) } else { Ok(dir) }
}

/// The folder `name` of `dir`, itself and not where a link leads.
fn deeper(root: Option<&Root>, dir: &Opened, name: &OsStr) -> Result<Opened, Why> {
    let real = dir.real.join(name);
    if let Some(root) = root {
        root.refuse_never(&real)?;
    }
    let fd = openat(dir.fd.as_fd(), name, DIR | libc::O_NOFOLLOW | libc::O_CLOEXEC, 0)?;
    Ok(Opened { fd, real })
}

impl Upload {
    /// Goes down to the file's folder. `make`: the missing ones are made, and one whose name a file or a link has gets
    /// another name, the same for all that is in it; otherwise it stops at the deepest one there is.
    fn down(&self, root: &Root, item: &Item, make: bool) -> Result<Opened, Why> {
        let mut dir = open_folder(root, &self.into)?;
        let folders = &item.names[..item.names.len().saturating_sub(1)];
        // Held until the last one is there: of two files in one new folder, one makes it.
        let mut known = lock_of(&self.folders);
        let mut asked = String::new();
        for name in folders {
            asked.push('/');
            asked.push_str(name);
            let own = known.get(&asked).unwrap_or(name).clone();
            let there = lstat_at(dir.fd.as_fd(), OsStr::new(&own))?;
            let is_dir = there.as_ref().is_some_and(|st| kind_of(st) == Kind::Dir);
            let leaf = if is_dir {
                own
            } else if !make {
                return Ok(dir);
            } else {
                let mut tried = 1;
                loop {
                    let leaf = if tried == 1 { own.clone() } else { numbered(name, tried, false) };
                    root.refuse_never(&dir.real.join(OsStr::new(&leaf)))?;
                    match make_dir_at(dir.fd.as_fd(), OsStr::new(&leaf)) {
                        Ok(()) => {
                            lock_of(&self.made).push(dir.real.join(OsStr::new(&leaf)));
                            break leaf;
                        }
                        Err(e) if e.raw_os_error() == Some(libc::EEXIST) && self.into.exact => return Err(Why::Moved),
                        Err(e) if e.raw_os_error() == Some(libc::EEXIST) && tried < NAMES_TRIED => tried += 1,
                        Err(e) => return Err(e.into()),
                    }
                }
            };
            dir = deeper(Some(root), &dir, OsStr::new(&leaf))?;
            known.insert(asked.clone(), leaf);
        }
        Ok(dir)
    }
}

/// The temporary file gets `leaf`, or the next name like it that is free. Never over anything.
fn new_name(temp: &Temp, to: BorrowedFd, leaf: &OsStr) -> Result<OsString, Why> {
    let own = leaf.to_string_lossy();
    for n in 1..=NAMES_TRIED {
        let name = if n == 1 { leaf.to_os_string() } else { numbered(&own, n, true).into() };
        match rename_new_into(temp.dir.fd.as_fd(), &temp.name, to, &name) {
            Ok(()) => return Ok(name),
            Err(Refusal::Exists) => {}
            Err(why) => return Err(why.into()),
        }
    }
    Err(Why::Failed("every name like it is taken".into()))
}

/// What of the upload is on the disk already, each name once, with the files it is about; notes the files that can be
/// replaced.
fn taken(dir: &Opened, items: &mut [Item]) -> Result<Vec<TakenName>, Why> {
    let mut all: Vec<TakenName> = Vec::new();
    let mut told: HashMap<String, usize> = HashMap::new();
    for (file, item) in (0u32..).zip(items).filter(|(_, i)| !i.names.is_empty()) {
        let mut at = Opened { fd: dir.fd.try_clone()?, real: dir.real.clone() };
        let last = item.names.len() - 1;
        for (n, name) in item.names.iter().enumerate() {
            let Some(st) = lstat_at(at.fd.as_fd(), OsStr::new(name))? else { break };
            let kind = kind_of(&st);
            if n < last && kind == Kind::Dir {
                at = deeper(None, &at, OsStr::new(name))?;
                continue;
            }
            let replace = n == last && kind == Kind::File;
            if replace {
                item.seen = Some(Was::of(&st));
            }
            let path = item.names[..=n].join("/");
            match told.get(&path) {
                Some(at) => all[*at].files.push(file),
                None => {
                    told.insert(path.clone(), all.len());
                    all.push(TakenName { files: vec![file], path, folder: n < last, replace });
                }
            }
            break;
        }
    }
    Ok(all)
}

/// The names of an upload's file. They come from anybody's computer, and from a page: what is not seen, or turns the text
/// around, becomes `_`; what no file may be called here is refused, in words.
fn clean(path: &str, foreign: bool) -> Result<Vec<String>, &'static str> {
    let mut names = Vec::new();
    for name in path.split('/') {
        if name.is_empty() || name == "." || name == ".." || name.contains('\0') {
            return Err("that is no name for a file");
        }
        let safe = seen(name);
        if is_git(OsStr::new(name)) || is_git(OsStr::new(&safe)) {
            return Err("the .git folder is not uploaded");
        }
        if foreign && (denied_name(OsStr::new(name)) || denied_name(OsStr::new(&safe))) {
            return Err("a file that can make something run is not uploaded for a plugin");
        }
        if own_temp(&safe) {
            return Err("agentloft calls its own unfinished files so");
        }
        if safe.len() > NAME_BYTES {
            return Err("its name is too long");
        }
        names.push(safe);
    }
    // As deep as the fence goes.
    RelPath::parse(&names.join("/")).map_err(|_| "its path is too long")?;
    Ok(names)
}

/// A name without what is not seen in it: the one it is written under, and the one a window is told.
fn seen(name: &str) -> String {
    name.chars().map(|c| if unseen(c) { '_' } else { c }).collect()
}

/// Whether an upload may go into the folder `real`: no `.git` in its path, and for a plugin that is not agentloft's own
/// none of the folders whose files run.
pub fn may_go(real: &RelPath, foreign: bool) -> bool {
    !real.names().iter().any(|n| is_git(n) || (foreign && denied_name(n)))
}

/// `name (2).md`, so the same program opens it, and for a folder `name.d (2)`; short enough for the disk.
pub(super) fn numbered(name: &str, n: u32, file: bool) -> String {
    let end = if file { name.rfind('.').filter(|at| *at > 0).unwrap_or(name.len()) } else { name.len() };
    let (mut stem, ext) = name.split_at(end);
    let more = format!(" ({n})");
    while stem.len() + more.len() + ext.len() > NAME_BYTES && !stem.is_empty() {
        stem = &stem[..stem.floor_char_boundary(stem.len() - 1)];
    }
    format!("{stem}{more}{ext}")
}

#[cfg(test)]
#[path = "upload_tests.rs"]
mod tests;
