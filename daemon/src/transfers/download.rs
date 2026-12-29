//! Downloads (ADRs 0014, 0058; design 020, section 8): a file, or a folder as a .zip, on its way to the person's browser.
//! A window asks for one on its socket ([`Downloads::begin`]) and fetches it with the token it gets ([`Downloads::start`]).
//! One thread reads the disk and hands the bytes on a few chunks at a time, so nothing is held whole. A download ends with
//! its connection (the device was removed, the window went away), when the person says so, when its folder or its project
//! is taken back, and at a deadline; then the answer is cut off, which a browser never takes for a whole file. How it goes
//! and how it ended is told to the window that asked ([`DownloadProgress`]), and to nobody else.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsFd;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentloft_protocol::{DownloadData, DownloadProgress, DownloadState, ErrorCode, ProjectId, WireError};
use axum::body::{Body, Bytes};
use icu_normalizer::ComposingNormalizerBorrowed;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

use super::own::Kept;
use super::tokens::{TTL, Tokens};
use super::unseen;
use super::upload::numbered;
use super::zip::{Meta, Zip};
use crate::auth::front_door::Place;
use crate::files::allowed::Spot;
use crate::files::{self, Mark};
use crate::outbox::Outbox;
use crate::plugins::fence::{Refusal, RelPath, Root, fold};
use crate::plugins::files::{Kind, Stop, fstat, kind_of, lstat_at, own_temp, read_names};
use crate::plugins::ignored::is_git;
use crate::plugins::ports::Fence;
use crate::router::ConnectionId;

/// The most of a folder in one .zip, as on the disk.
pub const FOLDER_BYTES: u64 = 2 << 30;
pub const FOLDER_FILES: usize = 20_000;
/// Folders count too: with the files they stay far from what a .zip can hold.
const FOLDER_ENTRIES: usize = 60_000;
/// The names in a .zip are the one thing of it that is held.
const NAMES_BYTES: usize = 16 << 20;
/// Downloads at once, waiting for their request or running.
pub const PER_CONNECTION: usize = 3;
pub const AT_ONCE: usize = 8;
const CHUNK: usize = 64 * 1024;
/// Chunks waiting for the browser to take them.
const WAITING: usize = 4;
/// How often a download says how it goes.
const TELL_EVERY: Duration = Duration::from_millis(500);
/// How long one may take: this, and more for a bigger one, down to the slowest rate still served, in bytes a second.
const LEAST_TIME: Duration = Duration::from_secs(300);
const LEAST_RATE: u64 = 32 * 1024;

/// What is downloaded.
#[derive(Debug, Clone)]
pub struct Wanted {
    pub project: ProjectId,
    /// As a pane keeps it.
    pub path: String,
    pub spot: Spot,
    /// What it is saved as.
    pub name: String,
    pub folder: bool,
    /// The bytes of its files.
    pub size: u64,
    /// A plugin keeps it itself: these are its bytes, and it is at no spot.
    pub own: Option<Kept>,
}

/// Why a download ended before its end.
#[derive(Debug, Clone, PartialEq, Eq)]
enum End {
    /// By the person, or because the browser stopped taking it.
    Cancelled,
    TooBig,
    Failed(String),
}

impl End {
    fn said(&self) -> String {
        match self {
            End::Cancelled => "the download ended".into(),
            End::TooBig => "a folder downloads up to 2 GB and 20,000 files, and this one has more: \
                            download the folders in it one by one"
                .into(),
            End::Failed(why) => why.clone(),
        }
    }
}

impl std::fmt::Display for End {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.said())
    }
}

impl std::error::Error for End {}

impl From<io::Error> for End {
    fn from(e: io::Error) -> End {
        // The packer hands on what stopped the one it writes to ([`Sink`]).
        match e.get_ref().and_then(|e| e.downcast_ref::<End>()) {
            Some(end) => end.clone(),
            None if e.kind() == io::ErrorKind::FileTooLarge => End::TooBig,
            None => End::Failed("it could not be read to the end".into()),
        }
    }
}

impl From<Refusal> for End {
    fn from(why: Refusal) -> End {
        End::Failed(match why {
            Refusal::NotFound | Refusal::NotDir | Refusal::NotFile => "it is not there any more".into(),
            Refusal::Outside => "it leads out of its folder now".into(),
            Refusal::Failed => "it cannot be read".into(),
            _ => why.wire().message,
        })
    }
}

struct Entry {
    connection: ConnectionId,
    outbox: Outbox,
    wanted: Wanted,
    /// `Some`: it ends.
    stop: watch::Sender<Option<End>>,
    /// Its request came.
    running: bool,
    until: Instant,
}

#[derive(Default)]
struct Book {
    last: u32,
    entries: HashMap<u32, Entry>,
}

/// The downloads waiting for their request, and those that run.
#[derive(Default)]
pub struct Downloads {
    tokens: Tokens<u32>,
    book: Arc<Mutex<Book>>,
}

/// Taken with its token: to be sent, or refused. Dropped, it is over.
pub struct Taken {
    id: u32,
    outbox: Outbox,
    pub wanted: Wanted,
    stop: watch::Receiver<Option<End>>,
    book: Arc<Mutex<Book>>,
}

impl Drop for Taken {
    fn drop(&mut self) {
        self.book.lock().expect("downloads lock").entries.remove(&self.id);
    }
}

fn tell(outbox: &Outbox, data: &DownloadData) {
    outbox.send_event::<DownloadProgress>(data);
}

impl Downloads {
    fn lock(&self) -> std::sync::MutexGuard<'_, Book> {
        self.book.lock().expect("downloads lock")
    }

    /// A download for the caller on `connection`: its number and its token.
    pub fn begin(
        &self,
        connection: ConnectionId,
        outbox: &Outbox,
        wanted: Wanted,
        now: Instant,
    ) -> Result<(u32, String), WireError> {
        let mut book = self.lock();
        book.entries.retain(|_, e| e.running || !e.outbox.is_closed() && e.until > now);
        let mine = book.entries.values().filter(|e| e.connection == connection).count();
        if mine >= PER_CONNECTION || book.entries.len() >= AT_ONCE {
            let why = "that many files are downloading already: try again when one is done";
            return Err(WireError::new(ErrorCode::Limited, why));
        }
        let id = book.last.wrapping_add(1);
        let token = self.tokens.mint(connection, outbox, id, now)?;
        book.last = id;
        let (outbox, stop) = (outbox.clone(), watch::Sender::new(None));
        book.entries.insert(id, Entry { connection, outbox, wanted, stop, running: false, until: now + TTL });
        Ok((id, token))
    }

    /// Spends a token brought from `place`.
    pub fn start(&self, token: &str, place: Place) -> Option<Taken> {
        let held = self.tokens.take(token, place, Instant::now())?;
        let mut book = self.lock();
        let entry = book.entries.get_mut(&held.of).filter(|e| !e.running)?;
        entry.running = true;
        let (wanted, stop) = (entry.wanted.clone(), entry.stop.subscribe());
        Some(Taken { id: held.of, outbox: held.outbox, wanted, stop, book: self.book.clone() })
    }

    fn end(&self, which: impl Fn(u32, &Entry) -> bool, end: End) {
        self.lock().entries.retain(|id, e| {
            if !which(*id, e) {
                return true;
            }
            e.stop.send_replace(Some(end.clone()));
            if !e.running {
                tell(&e.outbox, &ended(*id, &end, e.wanted.size));
            }
            // One that runs is taken out by its own end.
            e.running
        });
    }

    /// The person ends a download of theirs.
    pub fn cancel(&self, connection: ConnectionId, id: u32) {
        self.end(|n, e| n == id && e.connection == connection, End::Cancelled);
    }

    /// `project` is gone, or a folder outside it was taken back: what may not be read there any more ends.
    pub fn taken_back(&self, project: &ProjectId, still: impl Fn(&Wanted) -> bool) {
        let end = End::Failed("its folder may not be read any more".into());
        self.end(|_, e| e.wanted.project == *project && !still(&e.wanted), end);
    }

    pub fn disconnected(&self, connection: ConnectionId) {
        self.tokens.forget(connection);
        self.end(|_, e| e.connection == connection, End::Cancelled);
    }

    #[cfg(test)]
    pub fn count(&self) -> usize {
        self.lock().entries.len()
    }
}

fn ended(download: u32, end: &End, size: u64) -> DownloadData {
    let (state, error) = match end {
        End::Cancelled => (DownloadState::Cancelled, None),
        End::TooBig | End::Failed(_) => (DownloadState::Failed, Some(end.said())),
    };
    DownloadData { download, state, sent: 0.0, total: size as f64, left_out: 0, error }
}

// ---- what is sent ---------------------------------------------------------------------------------------------------

/// How far a download is, for the thread that reads and packs.
#[derive(Default)]
struct Gauge {
    read: Cell<u64>,
    left_out: Cell<u32>,
}

impl Gauge {
    fn leave_out(&self) {
        self.left_out.set(self.left_out.get() + 1);
    }
}

/// The bytes on their way: a [`Write`] whose other end is the answer's body.
struct Sink {
    to: mpsc::Sender<Bytes>,
    buf: Vec<u8>,
    stop: watch::Receiver<Option<End>>,
    outbox: Outbox,
    deadline: Instant,
    /// Bytes handed on.
    sent: u64,
    gauge: Rc<Gauge>,
    /// How it goes, as told last.
    data: DownloadData,
    told: Instant,
}

impl Sink {
    /// Waits for `done`, for as long as the download may go on. `None` of it: nobody takes the bytes any more.
    fn wait<T>(&mut self, done: impl Future<Output = Option<T>>) -> Result<T, End> {
        let (stop, outbox) = (&mut self.stop, &self.outbox);
        tokio::runtime::Handle::current().block_on(async {
            tokio::select! {
                biased;
                () = outbox.closed() => Err(End::Cancelled),
                end = stop.wait_for(Option::is_some) => Err(end.ok().and_then(|e| e.clone()).unwrap_or(End::Cancelled)),
                () = tokio::time::sleep_until(self.deadline) => Err(End::Failed("it took too long".into())),
                done = done => done.ok_or(End::Cancelled),
            }
        })
    }

    fn hand_on(&mut self, chunk: Vec<u8>) -> io::Result<()> {
        let (n, to) = (chunk.len() as u64, self.to.clone());
        self.wait(async move { to.send(chunk.into()).await.ok() }).map_err(io::Error::other)?;
        self.sent += n;
        if self.told.elapsed() >= TELL_EVERY {
            self.told = Instant::now();
            self.say(DownloadState::Running);
        }
        Ok(())
    }

    fn say(&mut self, state: DownloadState) {
        self.data.state = state;
        self.data.left_out = self.gauge.left_out.get();
        self.data.sent = if state == DownloadState::Done { self.data.total } else { self.gauge.read.get() as f64 };
        tell(&self.outbox, &self.data);
    }

    /// Sends the rest, and waits until all of it was taken.
    fn last(&mut self, whole: &AtomicBool, taken: &AtomicU64) -> Result<(), End> {
        self.flush()?;
        whole.store(true, Ordering::Release);
        // Nobody else sends: the body ends once this is dropped.
        let to = std::mem::replace(&mut self.to, mpsc::channel(1).0);
        let empty = self.wait(async move { to.reserve_many(WAITING).await.map(drop).ok() });
        // The answer's end may be dropped with everything in the browser's hands, which is no end before the end. And with
        // every place free again all of it was taken, though the last of it may not be counted yet.
        if taken.load(Ordering::Acquire) == self.sent { Ok(()) } else { empty }
    }
}

impl Write for Sink {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let n = bytes.len().min(CHUNK - self.buf.len());
        self.buf.extend_from_slice(&bytes[..n]);
        if self.buf.len() == CHUNK {
            let full = std::mem::replace(&mut self.buf, Vec::with_capacity(CHUNK));
            self.hand_on(full)?;
        }
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        let rest = std::mem::take(&mut self.buf);
        if rest.is_empty() { Ok(()) } else { self.hand_on(rest) }
    }
}

/// An answer's body, and how long it is when that is known.
pub struct Sending {
    pub name: String,
    pub length: Option<u64>,
    pub body: Body,
}

impl Taken {
    /// Opens what is wanted, through the fence as at every lookup, and starts sending it. `None`: it cannot be read any
    /// more, which the window is told.
    pub async fn send(self, fence: Arc<dyn Fence>) -> Option<Sending> {
        let (opened, answer) = tokio::sync::oneshot::channel();
        tokio::task::spawn_blocking(move || {
            if let Err(end) = self.run(&*fence, opened) {
                tell(&self.outbox, &ended(self.id, &end, self.wanted.size));
            }
        });
        answer.await.ok()
    }

    /// Dropping `opened` makes the answer the same empty refusal a stranger gets.
    fn run(&self, fence: &dyn Fence, opened: tokio::sync::oneshot::Sender<Sending>) -> Result<(), End> {
        let source = Source::open(fence, &self.wanted)?;
        let total = source.length().unwrap_or(self.wanted.size);
        let (to, from) = mpsc::channel(WAITING);
        let (whole, taken) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicU64::new(0)));
        let sending = Sending {
            name: self.wanted.name.clone(),
            length: source.length(),
            body: body(from, whole.clone(), taken.clone(), self.stop.clone(), self.outbox.clone()),
        };
        let gauge = Rc::<Gauge>::default();
        let mut sink = Sink {
            to,
            buf: Vec::with_capacity(CHUNK),
            stop: self.stop.clone(),
            outbox: self.outbox.clone(),
            deadline: Instant::now() + LEAST_TIME + Duration::from_secs(total / LEAST_RATE),
            sent: 0,
            gauge: gauge.clone(),
            data: DownloadData { total: total as f64, ..ended(self.id, &End::Cancelled, 0) },
            told: Instant::now(),
        };
        sink.say(DownloadState::Running);
        opened.send(sending).map_err(|_| End::Cancelled)?;
        match source {
            Source::Own(kept) => {
                for chunk in kept.0.chunks(CHUNK) {
                    gauge.read.set(gauge.read.get() + chunk.len() as u64);
                    sink.write_all(chunk)?;
                }
            }
            Source::File(file, mark) => write_file(&file, &mark, &mut sink)?,
            Source::Folder(root, top, name) => write_folder(&root, &top, &name, &gauge, &mut sink)?,
        }
        sink.last(&whole, &taken)?;
        sink.say(DownloadState::Done);
        Ok(())
    }
}

/// The body: what `from` brings, cut off as soon as the download ends before its end.
fn body(
    from: mpsc::Receiver<Bytes>,
    whole: Arc<AtomicBool>,
    taken: Arc<AtomicU64>,
    stop: watch::Receiver<Option<End>>,
    outbox: Outbox,
) -> Body {
    let state = Some((from, whole, taken, stop, outbox));
    Body::from_stream(futures_util::stream::unfold(state, move |state| async move {
        let (mut from, whole, taken, mut stop, outbox) = state?;
        let next = tokio::select! {
            biased;
            () = outbox.closed() => None,
            // Without its sender the download itself is over, and what it left here is still to be taken.
            Some(()) = async { stop.wait_for(Option::is_some).await.map(drop).ok() } => None,
            chunk = from.recv() => Some(chunk),
        };
        match next {
            Some(Some(chunk)) => {
                taken.fetch_add(chunk.len() as u64, Ordering::Release);
                Some((Ok(chunk), Some((from, whole, taken, stop, outbox))))
            }
            Some(None) if whole.load(Ordering::Acquire) => None,
            _ => Some((Err(io::Error::other("the download ended")), None)),
        }
    }))
}

// ---- what is read ---------------------------------------------------------------------------------------------------

enum Source {
    Own(Kept),
    File(File, Mark),
    /// With the name of its top folder in the .zip.
    Folder(Root, RelPath, String),
}

impl Source {
    fn open(fence: &dyn Fence, wanted: &Wanted) -> Result<Source, End> {
        if let Some(own) = &wanted.own {
            return Ok(Source::Own(own.clone()));
        }
        let root = wanted.spot.root(fence).map_err(|e| End::Failed(e.message))?;
        if wanted.folder {
            let name = wanted.name.strip_suffix(".zip").unwrap_or(&wanted.name).to_string();
            return Ok(Source::Folder(root, RelPath::parse(&wanted.spot.path)?, name));
        }
        let file = files::open(&root, &wanted.spot.path)?;
        let mark = Mark::of(&file)?;
        Ok(Source::File(file, mark))
    }

    fn length(&self) -> Option<u64> {
        match self {
            Source::Own(kept) => Some(kept.0.len() as u64),
            Source::File(_, mark) => Some(mark.size),
            Source::Folder(..) => None,
        }
    }
}

/// Counts what is read.
struct Counted<'a>(io::Take<&'a File>, &'a Gauge);

impl Read for Counted<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.0.read(buf)?;
        self.1.read.set(self.1.read.get() + n as u64);
        Ok(n)
    }
}

/// The bytes it had when it was opened. What was added since is not sent; a file changed in another way ends as a broken
/// download, for its last chunk goes out only once it is known that it was not.
fn write_file(file: &File, mark: &Mark, sink: &mut Sink) -> Result<(), End> {
    let gauge = sink.gauge.clone();
    let mut from = Counted(file.take(mark.size), &gauge);
    let (mut left, mut chunk) = (mark.size, vec![0u8; CHUNK]);
    while left > 0 {
        let n = match from.read(&mut chunk) {
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        };
        left -= n as u64;
        if n == 0 || left == 0 && !mark.holds(&Mark::of(file)?) {
            return Err(End::Failed("the file changed while it was downloaded: try again".into()));
        }
        sink.write_all(&chunk[..n])?;
    }
    Ok(())
}

fn write_folder(root: &Root, top: &RelPath, name: &str, gauge: &Gauge, sink: &mut Sink) -> Result<(), End> {
    let stop = Stop::at(sink.deadline.into_std());
    let mut zip = Zip::new(sink);
    walk(root, top, name, &stop, &mut |at| {
        match at {
            At::LeftOut => gauge.leave_out(),
            At::Folder(name, meta) => zip.folder(name, meta)?,
            At::File(name, meta, rel, size) => match open_plain(root, rel) {
                Some(file) => zip_file(&mut zip, name, meta, &file, size, gauge)?,
                None => gauge.leave_out(),
            },
        }
        Ok(())
    })?;
    zip.finish()?;
    Ok(())
}

/// Puts a file into the .zip, as long as it was when the walk met it: never more, so the limit holds whatever grows
/// meanwhile, and one that is shorter by now, before the read or under it, ends the download. Half a file in a whole .zip
/// would look like all of it.
fn zip_file(
    zip: &mut Zip<impl Write>,
    name: &str,
    meta: Meta,
    file: &File,
    size: u64,
    gauge: &Gauge,
) -> Result<(), End> {
    let before = gauge.read.get();
    zip.file(name, meta, &mut Counted(file.take(size), gauge))?;
    if gauge.read.get() - before < size {
        return Err(End::Failed("a file in it changed while it was downloaded: try again".into()));
    }
    Ok(())
}

/// A file as the walk met it: no link took its place. `None`: it went away, or cannot be read.
fn open_plain(root: &Root, rel: &RelPath) -> Option<File> {
    let opened = root.open_at(rel, libc::O_RDONLY | libc::O_NONBLOCK).ok().filter(|o| o.real == *rel)?;
    let file = File::from(opened.fd);
    file.metadata().is_ok_and(|m| m.is_file()).then_some(file)
}

/// What a walk meets, with its name in the .zip.
enum At<'a> {
    Folder(&'a str, Meta),
    File(&'a str, Meta, &'a RelPath, u64),
    /// A link, a pipe or a device, or what cannot be read.
    LeftOut,
}

#[allow(clippy::unnecessary_cast)]
fn meta(st: &libc::stat, least: u32) -> Meta {
    // The person can always read and remove what they unpack.
    Meta { mode: st.st_mode as u32 & 0o777 | least, modified: st.st_mtime as i64 }
}

/// Goes over the folder `top`, called `name`, within the limits. No link is followed, `.git` is left out at any depth,
/// and so is a save's own temporary file.
fn walk(
    root: &Root,
    top: &RelPath,
    name: &str,
    stop: &Stop,
    visit: &mut dyn FnMut(At<'_>) -> Result<(), End>,
) -> Result<(), End> {
    let first = root.open_at(top, libc::O_DIRECTORY | libc::O_RDONLY)?;
    if first.real.names().iter().any(|n| is_git(n)) {
        return Err(End::Failed("the .git folder is not downloaded".into()));
    }
    let (mut bytes, mut files, mut entries, mut names) = (0u64, 0usize, 0usize, 0usize);
    let mut folders = vec![(first.real.clone(), name.to_string())];
    let mut first = Some(first);
    while let Some((at, name)) = folders.pop() {
        if stop.now() {
            return Err(End::Failed("the folder takes too long to read".into()));
        }
        let dir = match first.take() {
            Some(dir) => Some(dir),
            None => root.open_at(&at, libc::O_DIRECTORY | libc::O_RDONLY).ok().filter(|d| d.real == at),
        };
        let read = dir.and_then(|dir| {
            let names = read_names(dir.fd.as_fd(), FOLDER_ENTRIES, stop).ok()?;
            Some((fstat(dir.fd.as_fd()).ok()?, dir, names))
        });
        let Some((st, dir, inside)) = read else {
            visit(At::LeftOut)?;
            continue;
        };
        entries += 1 + inside.names.len();
        if inside.more || entries > FOLDER_ENTRIES {
            return Err(End::TooBig);
        }
        visit(At::Folder(&name, meta(&st, 0o700)))?;
        let mut deeper = Vec::new();
        for (leaf, said) in said_all(inside.names) {
            let known = leaf.to_str().is_some_and(own_temp);
            if is_git(&leaf) || known {
                continue;
            }
            let st = match lstat_at(dir.fd.as_fd(), &leaf) {
                Ok(Some(st)) => st,
                // It went away since the folder was read.
                Ok(None) => continue,
                Err(_) => {
                    visit(At::LeftOut)?;
                    continue;
                }
            };
            let (rel, path) = (at.join(&leaf), format!("{name}/{said}"));
            names += path.len();
            if names > NAMES_BYTES {
                return Err(End::TooBig);
            }
            match kind_of(&st) {
                Kind::Dir => deeper.push((rel, path)),
                Kind::File => {
                    let size = u64::try_from(st.st_size).unwrap_or(0);
                    (bytes, files) = (bytes.saturating_add(size), files + 1);
                    if bytes > FOLDER_BYTES || files > FOLDER_FILES {
                        return Err(End::TooBig);
                    }
                    visit(At::File(&path, meta(&st, 0o600), &rel, size))?;
                }
                Kind::Link | Kind::Other => visit(At::LeftOut)?,
            }
        }
        // The last one is next.
        folders.extend(deeper.into_iter().rev());
    }
    Ok(())
}

/// The bytes in the folder `path`, or why it is not downloaded.
pub fn measure(root: &Root, path: &str, stop: &Stop) -> Result<u64, WireError> {
    let mut size = 0;
    let top = RelPath::parse(path).map_err(Refusal::wire)?;
    let walked = walk(root, &top, "", stop, &mut |at| {
        if let At::File(_, _, _, n) = at {
            size += n;
        }
        Ok(())
    });
    match walked {
        Ok(()) => Ok(size),
        Err(end) => {
            let e = WireError::new(ErrorCode::Refused, end.said());
            Err(if end == End::TooBig { e.because(Refusal::TooBig.reason()) } else { e })
        }
    }
}

/// A name on the disk as a download has it. The disk allows anything but `/`: here nothing is left that another system
/// takes for a path (`C:`) or for another name (Windows drops a dot or a space at the end), and nothing that is not seen
/// or turns the text around.
pub fn said(name: &OsStr) -> String {
    let safe = |c: char| if unseen(c) || matches!(c, '/' | '\\' | ':') { '_' } else { c };
    let mut said: String = name.to_string_lossy().chars().map(safe).collect();
    if said.ends_with(['.', ' ']) {
        said.pop();
        said.push('_');
    }
    said
}

/// The names of one folder in order, each with the one it has in the .zip: no two alike, also on a disk that takes two
/// cases, or two spellings of one letter, for one name.
fn said_all(names: Vec<(OsString, Option<Kind>)>) -> Vec<(OsString, String)> {
    let alike = |said: &str| ComposingNormalizerBorrowed::new_nfc().normalize(&fold(OsStr::new(said))).into_owned();
    let mut names: Vec<_> = names.into_iter().map(|(n, k)| (said(&n), n, k)).map(|(said, n, k)| (n, said, k)).collect();
    names.sort_by(|a, b| a.0.cmp(&b.0));
    let mut used = HashSet::new();
    let (_, others): (Vec<_>, Vec<_>) =
        names.iter_mut().partition(|(name, said, _)| name.as_os_str() == OsStr::new(said) && used.insert(alike(said)));
    // Where the search goes on for the next one of the same name: thousands may be alike.
    let mut next: HashMap<String, u32> = HashMap::new();
    for (_, said, kind) in others {
        let n = next.entry(alike(said)).or_insert(1);
        let mut free = said.clone();
        while !used.insert(alike(&free)) {
            *n += 1;
            free = numbered(said, *n, *kind != Some(Kind::Dir));
        }
        *said = free;
    }
    names.into_iter().map(|(name, said, _)| (name, said)).collect()
}

#[cfg(test)]
#[path = "download_tests.rs"]
mod tests;
