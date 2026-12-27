//! `ctx.files` through the daemon (ADR 0026): read, write (compare-and-swap by revision), list, stat, remove and rename
//! beneath a grant's folder, every lookup through the fence (`fence.rs`). These are blocking calls on a [`Root`]; the
//! handlers run them off the async workers, 16 at a time per host.
//!
//! A write is a temporary file beside the target, then a rename beneath the same folder, so a reader never sees half a
//! file and a hard link is replaced, never written through. A link the plugin names as the target is resolved beneath
//! the root and the file it leads to is replaced in its own folder (the link stays a link). The deny list is checked on
//! the resolved path of every name a write touches: the target, both names of a rename, every folder a write creates.
//!
//! A revision is a hash of the file's (device, inode, size, mtime, ctime): any write, by the plugin or anyone else,
//! changes it. The check before the rename leaves a window against a writer outside the daemon (an editor, an agent);
//! the daemon's own writes to one path take a lock, so two plugin writes never interleave there.

use std::ffi::{CStr, CString, OsStr, OsString};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use sha2::{Digest, Sha256};

use super::fence::{Opened, Refusal, RelPath, Root, fold, openat};
use super::ignored::Level;
use crate::ports::Time;

/// At most this many entries in one page of a listing.
pub const LIST_PAGE: usize = 1000;

/// What a name beneath the root is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    File,
    Dir,
    /// A link that leaves the grant, dangles or loops: shown, never followed.
    Link,
    /// A pipe, socket or device.
    Other,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::File => "file",
            Kind::Dir => "dir",
            Kind::Link => "link",
            Kind::Other => "other",
        }
    }
}

/// A name's metadata as the wire carries it. `link` is true for a link that resolves inside the grant (then the rest
/// is its target's) and for one that does not (then `kind` is [`Kind::Link`] and the rest is the link's own).
#[derive(Debug, Clone, PartialEq)]
pub struct Stat {
    pub kind: Kind,
    pub link: bool,
    /// Bytes; a double, so a file above 4 GiB fits the wire (no 64-bit integers there).
    pub size: f64,
    /// RFC 3339, UTC, milliseconds.
    pub mtime: String,
    pub revision: String,
}

/// One entry of a listing.
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub name: String,
    pub stat: Stat,
    /// Git ignores it; false too when that was not asked.
    pub ignored: bool,
}

/// Ends work on many files once nobody waits for it, or its time is over. Asked between two names.
#[derive(Clone)]
pub struct Stop {
    given_up: Arc<AtomicBool>,
    until: Instant,
}

impl Stop {
    pub fn at(until: Instant) -> Stop {
        Stop { given_up: Arc::default(), until }
    }

    pub fn now(&self) -> bool {
        self.given_up.load(Ordering::Relaxed) || Instant::now() >= self.until
    }

    /// The same work, with less time.
    pub fn sooner(&self, until: Instant) -> Stop {
        Stop { given_up: self.given_up.clone(), until: self.until.min(until) }
    }

    /// Held by whoever waits: dropped, the work ends.
    pub fn with_me(&self) -> impl Drop + Send + 'static {
        struct GivenUp(Arc<AtomicBool>);
        impl Drop for GivenUp {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Relaxed);
            }
        }
        GivenUp(self.given_up.clone())
    }
}

/// A page of a listing: entries sorted by the bytes of their names, `next` the name to pass as `after` for the next
/// page, `skipped` the names in the folder that are not UTF-8 (the wire cannot carry them).
#[derive(Debug, Clone, PartialEq)]
pub struct Listing {
    pub entries: Vec<Entry>,
    pub next: Option<String>,
    pub skipped: u32,
}

/// What a write expects of the file it replaces.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IfRevision {
    /// No expectation: create or replace.
    Any,
    /// `ifRevision: null`: the name must not exist (an exclusive create).
    Absent,
    /// The file must be at this revision now.
    Is(String),
}

#[cfg(target_os = "linux")]
const STAT_FLAGS: libc::c_int = libc::O_PATH;
#[cfg(not(target_os = "linux"))]
const STAT_FLAGS: libc::c_int = libc::O_RDONLY | libc::O_NONBLOCK;

const READ_FLAGS: libc::c_int = libc::O_RDONLY | libc::O_NONBLOCK;
const DIR_FLAGS: libc::c_int = libc::O_DIRECTORY | libc::O_RDONLY;

fn io_refusal(e: io::Error) -> Refusal {
    Refusal::from_io(&e)
}

fn c_name(name: &OsStr) -> Result<CString, Refusal> {
    CString::new(name.as_bytes()).map_err(|_| Refusal::BadPath)
}

pub(crate) fn fstat(fd: BorrowedFd) -> Result<libc::stat, Refusal> {
    // SAFETY: a zeroed `stat` is a valid buffer for the call to fill.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: a valid descriptor and buffer.
    if unsafe { libc::fstat(fd.as_raw_fd(), &mut st) } != 0 {
        return Err(io_refusal(io::Error::last_os_error()));
    }
    Ok(st)
}

/// `lstat` of one name in an opened folder; `None` when there is no such name.
pub(crate) fn lstat_at(dir: BorrowedFd, name: &OsStr) -> Result<Option<libc::stat>, Refusal> {
    let c = c_name(name)?;
    // SAFETY: as in `fstat`.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: a valid descriptor, C string and buffer.
    if unsafe { libc::fstatat(dir.as_raw_fd(), c.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
        let e = io::Error::last_os_error();
        return if e.raw_os_error() == Some(libc::ENOENT) { Ok(None) } else { Err(io_refusal(e)) };
    }
    Ok(Some(st))
}

pub(crate) fn kind_of(st: &libc::stat) -> Kind {
    match st.st_mode & libc::S_IFMT {
        libc::S_IFREG => Kind::File,
        libc::S_IFDIR => Kind::Dir,
        libc::S_IFLNK => Kind::Link,
        _ => Kind::Other,
    }
}

/// mtime and ctime in nanoseconds.
fn times(st: &libc::stat) -> (i64, i64) {
    (st.st_mtime * 1_000_000_000 + st.st_mtime_nsec, st.st_ctime * 1_000_000_000 + st.st_ctime_nsec)
}

/// The revision of what `st` describes: any change to the file, or a new file under the name, changes it.
pub fn revision(st: &libc::stat) -> String {
    let (mtime, ctime) = times(st);
    let mut h = Sha256::new();
    for n in [st.st_dev as i64, st.st_ino as i64, st.st_size, mtime, ctime] {
        h.update(n.to_le_bytes());
    }
    h.finalize()[..12].iter().map(|b| format!("{b:02x}")).collect()
}

fn stat_of(st: &libc::stat, link: bool) -> Stat {
    let (mtime, _) = times(st);
    Stat {
        kind: kind_of(st),
        link,
        size: st.st_size as f64,
        mtime: Time(mtime.div_euclid(1_000_000)).rfc3339(),
        revision: revision(st),
    }
}

/// Opens a regular file for reading. Refused when it is not a regular file, or bigger than `max` bytes (caps refuse,
/// never cut).
pub fn read(root: &Root, rel: &RelPath, max: u64) -> Result<(File, Stat), Refusal> {
    let opened = root.open_at(rel, READ_FLAGS)?;
    let st = fstat(opened.fd.as_fd())?;
    if kind_of(&st) != Kind::File {
        return Err(Refusal::NotFile);
    }
    if st.st_size as u64 > max {
        return Err(Refusal::TooBig);
    }
    Ok((File::from(opened.fd), stat_of(&st, false)))
}

/// A name's metadata, `None` when there is no such name. A link is resolved beneath the root.
pub fn stat(root: &Root, rel: &RelPath) -> Result<Option<Stat>, Refusal> {
    if rel.is_root() {
        let opened = root.open_at(rel, DIR_FLAGS)?;
        return Ok(Some(stat_of(&fstat(opened.fd.as_fd())?, false)));
    }
    let (dir, leaf) = root.parent(rel)?;
    entry_stat(root, &dir, &leaf, rel)
}

fn entry_stat(root: &Root, dir: &Opened, leaf: &OsStr, rel: &RelPath) -> Result<Option<Stat>, Refusal> {
    let Some(st) = lstat_at(dir.fd.as_fd(), leaf)? else { return Ok(None) };
    if kind_of(&st) != Kind::Link {
        return Ok(Some(stat_of(&st, false)));
    }
    match root.open_at(rel, STAT_FLAGS) {
        Ok(target) => Ok(Some(stat_of(&fstat(target.fd.as_fd())?, true))),
        Err(Refusal::Outside | Refusal::NotFound | Refusal::Loop | Refusal::NotDir | Refusal::Stale) => {
            Ok(Some(Stat { kind: Kind::Link, ..stat_of(&st, true) }))
        }
        Err(other) => Err(other),
    }
}

/// One page of a folder's entries after `after` (by the bytes of the names), at most `limit` (above
/// [`LIST_PAGE`]: refused). `ignored`: say of each whether git ignores it.
pub fn list(
    root: &Root,
    rel: &RelPath,
    after: Option<&str>,
    limit: usize,
    ignored: bool,
    stop: &Stop,
) -> Result<Listing, Refusal> {
    if limit > LIST_PAGE {
        return Err(Refusal::TooBig);
    }
    let dir = root.open_at(rel, DIR_FLAGS)?;
    let rules = if ignored { Some(Level::of(root, &dir.real, stop)?) } else { None };
    let mut names = read_names(dir.fd.as_fd(), usize::MAX, stop)?.names;
    names.sort_unstable_by(|(a, _), (b, _)| a.cmp(b));
    let mut skipped = 0;
    let mut entries = Vec::new();
    let mut next = None;
    for (name, _) in names {
        if stop.now() {
            return Err(Refusal::Stopped);
        }
        let Some(text) = name.to_str() else {
            skipped += 1;
            continue;
        };
        if after.is_some_and(|a| text.as_bytes() <= a.as_bytes()) {
            continue;
        }
        if entries.len() == limit {
            next = entries.last().map(|e: &Entry| e.name.clone());
            break;
        }
        let Some(stat) = entry_stat(root, &dir, &name, &rel.join(&name))? else { continue };
        let ignored = rules.as_ref().is_some_and(|r| r.ignores(&name, stat.kind == Kind::Dir && !stat.link));
        entries.push(Entry { name: text.to_string(), stat, ignored });
    }
    Ok(Listing { entries, next, skipped })
}

/// Names in a folder, in the disk's order, each with what it is where the folder itself says so.
#[derive(Default)]
pub(crate) struct Names {
    pub names: Vec<(OsString, Option<Kind>)>,
    /// There are more than were asked for.
    pub more: bool,
}

/// What `name` in an opened folder is; `None`: there is none.
pub(crate) fn kind_at(dir: BorrowedFd, name: &OsStr) -> Result<Option<Kind>, Refusal> {
    Ok(lstat_at(dir, name)?.as_ref().map(kind_of))
}

/// The names in an opened folder, at most `most`, without `.` and `..`.
pub(crate) fn read_names(dir: BorrowedFd, most: usize, stop: &Stop) -> Result<Names, Refusal> {
    // A duplicate, because `closedir` closes the descriptor it was given.
    // SAFETY: a valid descriptor; the duplicate is handed to `fdopendir`, which owns it from then on.
    let dup = unsafe { libc::fcntl(dir.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) };
    if dup < 0 {
        return Err(io_refusal(io::Error::last_os_error()));
    }
    // SAFETY: `dup` is a fresh descriptor of a folder.
    let stream = unsafe { libc::fdopendir(dup) };
    if stream.is_null() {
        let e = io::Error::last_os_error();
        // SAFETY: `fdopendir` failed, so `dup` is still ours to close.
        unsafe { libc::close(dup) };
        return Err(io_refusal(e));
    }
    // SAFETY: `stream` is valid; reading starts from the folder's beginning.
    unsafe { libc::rewinddir(stream) };
    let mut all = Names::default();
    let mut stopped = false;
    loop {
        // SAFETY: `stream` is valid until `closedir` below.
        let entry = unsafe { libc::readdir(stream) };
        if entry.is_null() {
            break;
        }
        stopped = stop.now();
        if stopped {
            break;
        }
        // SAFETY: `d_name` is a NUL-terminated name inside the entry `readdir` returned.
        let name = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) };
        let bytes = name.to_bytes();
        if bytes == b"." || bytes == b".." {
            continue;
        }
        if all.names.len() == most {
            all.more = true;
            break;
        }
        // SAFETY: the entry `readdir` returned.
        let kind = match unsafe { (*entry).d_type } {
            libc::DT_REG => Some(Kind::File),
            libc::DT_DIR => Some(Kind::Dir),
            libc::DT_LNK => Some(Kind::Link),
            // Some disks do not say.
            libc::DT_UNKNOWN => None,
            _ => Some(Kind::Other),
        };
        all.names.push((OsStr::from_bytes(bytes).to_os_string(), kind));
    }
    // SAFETY: closes the stream and `dup` with it.
    unsafe { libc::closedir(stream) };
    if stopped { Err(Refusal::Stopped) } else { Ok(all) }
}

/// Writes `src` (at most `max` bytes, else refused and nothing changed) to `rel`, making missing folders, as
/// `if_revision` allows; answers the new revision. `private` makes the file (and the folders it makes) the person's
/// alone (0600, 0700); otherwise a replaced file keeps its permission bits (never set-id), a new one is 0644.
pub fn write(
    root: &Root,
    rel: &RelPath,
    src: &mut dyn Read,
    max: u64,
    if_revision: &IfRevision,
    private: bool,
) -> Result<String, Refusal> {
    if !root.writable() {
        return Err(Refusal::ReadOnly);
    }
    let (parent, leaf) = rel.split_leaf().ok_or(Refusal::NotFile)?;
    let dir = ensure_dir(root, &parent, private)?;
    let (dir, leaf) = real_target(root, dir, leaf, rel)?;
    root.check_write(&dir.real.join(&leaf))?;
    // Checked before the bytes are read (a refusal costs no read), then again under the lock, just before the rename:
    // the bytes go into the temporary file unlocked, so a stream that stalls holds no other write's lock.
    let now = replaceable(dir.fd.as_fd(), &leaf, if_revision)?;
    let mode = if private {
        0o600
    } else {
        // `st_mode` is 32 bits on Linux and 16 on macOS.
        #[allow(clippy::unnecessary_cast)]
        now.as_ref().filter(|st| kind_of(st) == Kind::File).map_or(0o644, |st| st.st_mode as u32 & 0o777)
    };
    let temp = OsString::from(temp_name());
    let fd = openat(
        dir.fd.as_fd(),
        &temp,
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        0o600,
    )
    .map_err(io_refusal)?;
    let done = fill(fd, src, max, mode).and_then(|()| {
        let _guard = lock(root, &dir.real.join(&leaf));
        replaceable(dir.fd.as_fd(), &leaf, if_revision)?;
        let exclusive = matches!(if_revision, IfRevision::Absent);
        rename_at(dir.fd.as_fd(), &temp, dir.fd.as_fd(), &leaf, exclusive)?;
        let st = lstat_at(dir.fd.as_fd(), &leaf)?.ok_or(Refusal::Failed)?;
        Ok(revision(&st))
    });
    if done.is_err() {
        let _ = unlink_at(dir.fd.as_fd(), &temp, false);
    }
    done
}

/// What a write would replace at `leaf` (nothing, a file or a link), when `if_revision` allows it.
fn replaceable(dir: BorrowedFd, leaf: &OsStr, if_revision: &IfRevision) -> Result<Option<libc::stat>, Refusal> {
    let now = lstat_at(dir, leaf)?;
    if let Some(st) = &now
        && kind_of(st) != Kind::File
        && kind_of(st) != Kind::Link
    {
        return Err(Refusal::NotFile);
    }
    match (if_revision, &now) {
        (IfRevision::Any, _) => {}
        (IfRevision::Absent, Some(_)) => return Err(Refusal::Exists),
        (IfRevision::Absent, None) => {}
        (IfRevision::Is(want), Some(st)) if revision(st) == *want => {}
        (IfRevision::Is(_), _) => return Err(Refusal::Stale),
    }
    Ok(now)
}

/// Copies `src` into the temporary file, at most `max` bytes, then sets its mode and makes it durable.
/// An open file's metadata (an outside read's revision and size).
pub fn stat_file(file: &File) -> Result<Stat, Refusal> {
    let st = fstat(file.as_fd())?;
    if kind_of(&st) != Kind::File {
        return Err(Refusal::NotFile);
    }
    Ok(stat_of(&st, false))
}

/// A new name for a temporary file ([`own_temp`]).
pub(crate) fn temp_name() -> String {
    format!(".al-{:016x}.tmp", rand::random::<u64>())
}

/// Whether a name is one of the daemon's own temporary files, a write in progress (a watch does not report them).
pub fn own_temp(name: &str) -> bool {
    name.len() == 24
        && name.starts_with(".al-")
        && name.ends_with(".tmp")
        && name[4..20].bytes().all(|b| b.is_ascii_hexdigit())
}

fn fill(fd: OwnedFd, src: &mut dyn Read, max: u64, mode: u32) -> Result<(), Refusal> {
    let mut file = File::from(fd);
    let copied = io::copy(&mut src.take(max + 1), &mut file).map_err(io_refusal)?;
    if copied > max {
        return Err(Refusal::TooBig);
    }
    file.flush().map_err(io_refusal)?;
    // SAFETY: a valid descriptor.
    if unsafe { libc::fchmod(file.as_raw_fd(), mode as libc::mode_t) } != 0 {
        return Err(io_refusal(io::Error::last_os_error()));
    }
    file.sync_all().map_err(io_refusal)
}

/// A folder beneath the root, made (with every missing folder above it) when it does not exist. Every folder it makes
/// passes the deny list.
fn ensure_dir(root: &Root, rel: &RelPath, private: bool) -> Result<Opened, Refusal> {
    let names = rel.names();
    // The deepest folder of `rel` that exists, then the missing ones made one by one: a loop, so a deep path never
    // deepens the stack.
    let mut have = names.len();
    let mut dir = loop {
        let prefix = names[..have].iter().fold(RelPath::root(), |p, n| p.join(n));
        match root.open_at(&prefix, DIR_FLAGS) {
            Ok(opened) => break opened,
            Err(Refusal::NotFound) if have > 0 => have -= 1,
            Err(other) => return Err(other),
        }
    };
    for leaf in &names[have..] {
        root.check_write(&dir.real.join(leaf))?;
        let c = c_name(leaf)?;
        // SAFETY: a valid descriptor and C string.
        if unsafe { libc::mkdirat(dir.fd.as_raw_fd(), c.as_ptr(), if private { 0o700 } else { 0o755 }) } != 0 {
            let e = io::Error::last_os_error();
            if e.raw_os_error() != Some(libc::EEXIST) {
                return Err(io_refusal(e));
            }
        }
        dir = root.open_at(&dir.real.join(leaf), DIR_FLAGS)?;
    }
    Ok(dir)
}

/// Where a write to `leaf` in `dir` really lands: the name itself, or, when it is a link, the file it leads to beneath
/// the root, in that file's own folder.
fn real_target(root: &Root, dir: Opened, leaf: &OsStr, rel: &RelPath) -> Result<(Opened, OsString), Refusal> {
    match lstat_at(dir.fd.as_fd(), leaf)? {
        Some(st) if kind_of(&st) == Kind::Link => {
            let target = root.open_at(rel, STAT_FLAGS)?;
            if kind_of(&fstat(target.fd.as_fd())?) != Kind::File {
                return Err(Refusal::NotFile);
            }
            let (parent, name) = target.real.split_leaf().ok_or(Refusal::NotFile)?;
            let name = name.to_os_string();
            Ok((root.open_at(&parent, DIR_FLAGS)?, name))
        }
        _ => Ok((dir, leaf.to_os_string())),
    }
}

/// Removes a file, a link (never what it leads to) or an empty folder.
pub fn remove(root: &Root, rel: &RelPath) -> Result<(), Refusal> {
    if !root.writable() {
        return Err(Refusal::ReadOnly);
    }
    let (dir, leaf) = root.parent(rel)?;
    root.check_write(&dir.real.join(&leaf))?;
    let _guard = lock(root, &dir.real.join(&leaf));
    let st = lstat_at(dir.fd.as_fd(), &leaf)?.ok_or(Refusal::NotFound)?;
    unlink_at(dir.fd.as_fd(), &leaf, kind_of(&st) == Kind::Dir)
}

/// Makes a folder, with every missing one above it; never one that is there.
pub fn make_folder(root: &Root, rel: &RelPath) -> Result<(), Refusal> {
    if !root.writable() {
        return Err(Refusal::ReadOnly);
    }
    let (parent, leaf) = rel.split_leaf().ok_or(Refusal::Exists)?;
    let dir = ensure_dir(root, &parent, false)?;
    root.check_write(&dir.real.join(leaf))?;
    let c = c_name(leaf)?;
    // SAFETY: a valid descriptor and C string.
    if unsafe { libc::mkdirat(dir.fd.as_raw_fd(), c.as_ptr(), 0o755) } != 0 {
        return Err(io_refusal(io::Error::last_os_error()));
    }
    Ok(())
}

/// A file or a folder that is about to move: whole paths with no link in them, as the disk spells them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Moving {
    pub from: PathBuf,
    pub to: PathBuf,
}

/// Renames `from` to `to` beneath the same root; never over an existing name. `may` is asked just before, of what moves; a
/// link moves alone, and nothing that is open is under its name. Answers where it went.
pub fn rename(
    root: &Root,
    from: &RelPath,
    to: &RelPath,
    may: impl FnOnce(&Moving) -> Result<(), Refusal>,
) -> Result<Option<Moving>, Refusal> {
    if !root.writable() {
        return Err(Refusal::ReadOnly);
    }
    let (from_dir, from_leaf) = root.parent(from)?;
    let (to_dir, to_leaf) = root.parent(to)?;
    let (real_from, real_to) = (from_dir.real.join(&from_leaf), to_dir.real.join(&to_leaf));
    root.check_write(&real_from)?;
    root.check_write(&real_to)?;
    // A save of the file is over, or has not begun.
    let _guards = lock_both(root, &real_from, &real_to);
    let st = lstat_at(from_dir.fd.as_fd(), &from_leaf)?.ok_or(Refusal::NotFound)?;
    let whole = |real: &RelPath| real.names().iter().fold(root.real().to_path_buf(), |p, n| p.join(n));
    let mut moving = match kind_of(&st) {
        Kind::File | Kind::Dir => {
            let spelled = root.open_at(&real_from, STAT_FLAGS).map(|at| root.spelled(&at));
            Some(Moving { from: whole(spelled.as_ref().unwrap_or(&real_from)), to: whole(&real_to) })
        }
        _ => None,
    };
    if let Some(moving) = &moving {
        may(moving)?;
    }
    // On a disk that takes both cases for one, the new name is there already: it is the file itself.
    let itself = same_name(&from_dir, &from_leaf, &to_dir, &to_leaf, &st)?;
    rename_at(from_dir.fd.as_fd(), &from_leaf, to_dir.fd.as_fd(), &to_leaf, !itself)?;
    if let Some(moving) = &mut moving
        && let Ok(at) = root.open_at(&real_to, STAT_FLAGS)
    {
        moving.to = whole(&root.spelled(&at));
    }
    Ok(moving)
}

/// Whether both names are one entry of one folder, only spelled in another case.
fn same_name(from: &Opened, a: &OsStr, to: &Opened, b: &OsStr, st: &libc::stat) -> Result<bool, Refusal> {
    if a == b || fold(a) != fold(b) || from.real != to.real {
        return Ok(false);
    }
    let one = |st: &libc::stat| (st.st_dev, st.st_ino);
    if lstat_at(to.fd.as_fd(), b)?.as_ref().map(one) != Some(one(st)) {
        return Ok(false);
    }
    // Two hard links of one file have two entries: a plain rename would do nothing there, and say it had.
    let all = read_names(to.fd.as_fd(), usize::MAX, &Stop::at(Instant::now() + std::time::Duration::from_secs(5)))?;
    Ok(!all.names.iter().any(|(name, _)| name == b))
}

/// Makes the folder `name` in `dir`, never over anything.
pub(crate) fn make_dir_at(dir: BorrowedFd, name: &OsStr) -> io::Result<()> {
    let c = CString::new(name.as_bytes()).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: a valid descriptor and C string.
    match unsafe { libc::mkdirat(dir.as_raw_fd(), c.as_ptr(), 0o755) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

pub(crate) fn unlink_at(dir: BorrowedFd, name: &OsStr, folder: bool) -> Result<(), Refusal> {
    let c = c_name(name)?;
    let flags = if folder { libc::AT_REMOVEDIR } else { 0 };
    // SAFETY: a valid descriptor and C string.
    if unsafe { libc::unlinkat(dir.as_raw_fd(), c.as_ptr(), flags) } != 0 {
        return Err(io_refusal(io::Error::last_os_error()));
    }
    Ok(())
}

/// `renameat`; `exclusive` never replaces an existing name (`RENAME_NOREPLACE`, `RENAME_EXCL` on macOS).
pub(crate) fn rename_at(
    from_dir: BorrowedFd,
    from: &OsStr,
    to_dir: BorrowedFd,
    to: &OsStr,
    exclusive: bool,
) -> Result<(), Refusal> {
    renamed(from_dir, &c_name(from)?, to_dir, &c_name(to)?, exclusive).map_err(io_refusal)
}

/// [`rename_at`] to a new name in the same folder, on any disk. One that cannot promise never to replace a file (FAT,
/// exFAT) is asked whether the name is free, and then renames plainly: a file made between the two, a few microseconds
/// apart, is lost.
pub(crate) fn rename_new(dir: BorrowedFd, from: &OsStr, to: &OsStr) -> Result<(), Refusal> {
    rename_new_into(dir, from, dir, to)
}

/// [`rename_new`], from one folder to another.
pub(crate) fn rename_new_into(
    from_dir: BorrowedFd,
    from: &OsStr,
    to_dir: BorrowedFd,
    to: &OsStr,
) -> Result<(), Refusal> {
    match renamed(from_dir, &c_name(from)?, to_dir, &c_name(to)?, true) {
        Err(e) if no_such_rename(&e) => match lstat_at(to_dir, to)? {
            Some(_) => Err(Refusal::Exists),
            None => rename_at(from_dir, from, to_dir, to, false),
        },
        done => done.map_err(io_refusal),
    }
}

/// Whether a rename that is more than a plain one (exclusive, or an exchange) failed because the disk has no such.
pub(crate) fn no_such_rename(e: &io::Error) -> bool {
    e.raw_os_error()
        .is_some_and(|n| n == libc::ENOTSUP || n == libc::EOPNOTSUPP || n == libc::EINVAL || n == libc::ENOSYS)
}

fn renamed(from_dir: BorrowedFd, a: &CStr, to_dir: BorrowedFd, b: &CStr, exclusive: bool) -> io::Result<()> {
    #[cfg(test)]
    if exclusive && crate::files::save::plain_disk::here() {
        return Err(io::Error::from_raw_os_error(libc::ENOTSUP));
    }
    #[cfg(target_os = "linux")]
    // SAFETY: valid descriptors and C strings.
    let r = unsafe {
        let flags = if exclusive { libc::RENAME_NOREPLACE } else { 0 };
        libc::renameat2(from_dir.as_raw_fd(), a.as_ptr(), to_dir.as_raw_fd(), b.as_ptr(), flags)
    };
    #[cfg(target_os = "macos")]
    // SAFETY: valid descriptors and C strings.
    let r = unsafe {
        let flags = if exclusive { libc::RENAME_EXCL } else { 0 };
        libc::renameatx_np(from_dir.as_raw_fd(), a.as_ptr(), to_dir.as_raw_fd(), b.as_ptr(), flags)
    };
    if r == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

/// One path's lock; its place, so that two are always taken in one order.
type Stripe = parking_lot::MutexGuard<'static, ()>;
static STRIPES: [parking_lot::Mutex<()>; 64] = [const { parking_lot::Mutex::new(()) }; 64];

/// The daemon's own writes to one path, one at a time: a striped lock keyed by the root and the resolved name.
pub(crate) fn lock(root: &Root, real: &RelPath) -> Stripe {
    STRIPES[stripe(root, real)].lock()
}

/// [`lock`] for two paths.
fn lock_both(root: &Root, a: &RelPath, b: &RelPath) -> (Stripe, Option<Stripe>) {
    let (a, b) = (stripe(root, a), stripe(root, b));
    (STRIPES[a.min(b)].lock(), (a != b).then(|| STRIPES[a.max(b)].lock()))
}

fn stripe(root: &Root, real: &RelPath) -> usize {
    let mut h = Sha256::new();
    h.update(root.real().as_os_str().as_bytes());
    for n in real.names() {
        h.update(b"/");
        h.update(n.as_bytes());
    }
    h.finalize()[0] as usize % STRIPES.len()
}

impl From<Kind> for agentloft_protocol::FileKind {
    fn from(k: Kind) -> agentloft_protocol::FileKind {
        match k {
            Kind::File => agentloft_protocol::FileKind::File,
            Kind::Dir => agentloft_protocol::FileKind::Dir,
            Kind::Link => agentloft_protocol::FileKind::Link,
            Kind::Other => agentloft_protocol::FileKind::Other,
        }
    }
}

impl From<Stat> for agentloft_protocol::FileStat {
    fn from(s: Stat) -> agentloft_protocol::FileStat {
        let link = (s.link && s.kind != Kind::Link).then_some(true);
        agentloft_protocol::FileStat { kind: s.kind.into(), size: s.size, mtime: s.mtime, revision: s.revision, link }
    }
}

impl From<Listing> for agentloft_protocol::HostFilesListResult {
    fn from(l: Listing) -> agentloft_protocol::HostFilesListResult {
        let entries = l
            .entries
            .into_iter()
            .map(|e| agentloft_protocol::FileEntry {
                name: e.name,
                kind: e.stat.kind.into(),
                size: e.stat.size,
                mtime: e.stat.mtime,
                link: (e.stat.link && e.stat.kind != Kind::Link).then_some(true),
                ignored: e.ignored.then_some(true),
            })
            .collect();
        agentloft_protocol::HostFilesListResult { entries, next: l.next, skipped: (l.skipped > 0).then_some(l.skipped) }
    }
}

impl IfRevision {
    /// The wire's `ifRevision`: absent is any, `null` absent, a string that revision.
    pub fn from_wire(v: Option<Option<String>>) -> IfRevision {
        match v {
            None => IfRevision::Any,
            Some(None) => IfRevision::Absent,
            Some(Some(r)) => IfRevision::Is(r),
        }
    }
}

#[cfg(test)]
#[path = "files_tests.rs"]
mod tests;
