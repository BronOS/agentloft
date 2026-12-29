//! Saving an open file (ADR 0056): new text over the one version it is based on, whole or not at all.
//!
//! The text goes into a temporary file beside the target and reaches the disk there. Then the two files change places
//! in one step of the system (`RENAME_EXCHANGE`, `RENAME_SWAP` on a Mac), and only then is what came out compared, byte
//! for byte, with the version the text was based on. Anything else goes back in the same way, and the save is refused:
//! so a write by an agent in the moment between the last compare and the replace is noticed, not lost. While a refused
//! text goes back, the name shows it for a moment. When somebody writes to it there, or takes it away, there are two
//! texts of others and one name: the later one has the name, and the other stays beside it under the temporary name,
//! which the answer tells ([`Refused::Kept`]). Nothing but the refused text itself is deleted then.
//!
//! What can still be lost:
//! - **By a program that holds a file open** which a save takes away (the old one, or a refused text) and writes to it
//!   after the last compare: that file has no name any more. No save that replaces a file can see that.
//! - **On a disk that cannot exchange two files** (FAT, exFAT, HFS+, some network folders) by a write between a compare
//!   and the plain rename after it, a few microseconds apart.
//! - **A mode** given to the old text in the last moment before a crash.
//!
//! The exchange also means the name is never empty and never half a file: a crash or a full disk at any moment leaves
//! the old text or the new one. The temporary file is recorded in the store before it is made, and [`sweep`] removes at
//! the next start what a crash left, but for a text of somebody else: that one stays under the temporary name, and only
//! the daemon's log says so. All of it is blocking: off the async workers.

use std::ffi::{CString, OsStr, OsString};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::FileExt;

use agentloft_protocol::{FileReadOnly, FileText, LineEnds};
use sha2::{Digest as _, Sha256};

use super::{EDIT_MAX, Mark, full_revision, hex, read_only, regular, text};
use crate::plugins::fence::{Opened, Refusal, RelPath, Root, may_write, openat};
use crate::plugins::files::{
    fstat, lock, lstat_at, no_such_rename, own_temp, rename_at, rename_new, temp_name, unlink_at,
};
use crate::plugins::ports::Fence;
use crate::ports::{DomainError, SaveTemp, SaveTemps};

pub(crate) const DIR: libc::c_int = libc::O_DIRECTORY | libc::O_RDONLY;
const BOM: &str = "\u{feff}";
/// How often a refused text and what others write meanwhile change places before the save gives up on it.
pub(crate) const TURNS: usize = 16;

/// Why nothing was saved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refused {
    /// The file is not the version the text is based on.
    Changed,
    /// As `Changed`, and more than one text of others came in between: the one that is not in the file is beside it, under
    /// this name.
    Kept(String),
    ReadOnly(FileReadOnly),
    /// The text is above [`EDIT_MAX`].
    TooBig,
    /// The disk is full.
    NoSpace,
    Other(Refusal),
}

impl From<Refusal> for Refused {
    fn from(why: Refusal) -> Refused {
        Refused::Other(why)
    }
}

impl From<io::Error> for Refused {
    fn from(e: io::Error) -> Refused {
        match e.raw_os_error() {
            Some(libc::ENOSPC | libc::EDQUOT) => Refused::NoSpace,
            Some(libc::EACCES | libc::EPERM | libc::EROFS) => Refused::ReadOnly(FileReadOnly::NoWrite),
            _ => Refused::Other(Refusal::from_io(&e)),
        }
    }
}

impl From<DomainError> for Refused {
    fn from(e: DomainError) -> Refused {
        // SQLite has only words for it here.
        match e {
            DomainError::Store(why) if why.contains("disk is full") => Refused::NoSpace,
            _ => Refused::Other(Refusal::Failed),
        }
    }
}

/// What is saved.
pub struct Save<'a> {
    pub root: &'a Root,
    /// The pane's.
    pub path: &'a str,
    /// The revision the text is based on; `None`: there is no file, and it is made.
    pub base: Option<&'a str>,
    pub text: &'a str,
    /// Of a file that is made again: the mode it last had, where that is known.
    pub mode: Option<u32>,
    /// What opens it is a plugin that is not agentloft's own.
    pub foreign: bool,
}

/// What the file is after its save.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Saved {
    /// What the next save is based on.
    pub revision: String,
    pub size: u64,
    /// The revision of its mark alone, as the watch compares it; `None` when somebody has written to it since.
    pub mark: Option<String>,
}

/// The moments of a save, for the tests: what others do, or a crash, can come at any of them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    /// The file is the version the text is based on.
    Found,
    /// The temporary file is recorded, but not made.
    Recorded,
    /// Half of the text is in it.
    Half,
    /// All of it, and it is on the disk.
    Filled,
    /// The record says so.
    Ready,
    /// The file was compared for the last time.
    Checked,
    /// The two have changed places.
    Swapped,
    /// What came out is somebody else's, and is about to go back.
    Back,
    /// It is settled, and the temporary name still there.
    Settled,
}

pub fn save(temps: &dyn SaveTemps, save: &Save) -> Result<Saved, Refused> {
    save_by(temps, save, &mut |_| {})
}

fn save_by(temps: &dyn SaveTemps, save: &Save, step: &mut dyn FnMut(Step)) -> Result<Saved, Refused> {
    match save.base {
        Some(base) => replace(temps, save, base, step),
        None => create(temps, save, step),
    }
}

/// An opened file, read, with the folder it really is in.
struct There {
    file: File,
    st: libc::stat,
    mark: Mark,
    /// Empty when the file is too big to be edited.
    bytes: Vec<u8>,
    thing: Thing,
    dir: Opened,
    leaf: OsString,
    real: RelPath,
}

impl There {
    /// Opens and reads the file at `path`, links in the project followed. One that changes meanwhile is
    /// [`Refused::Changed`].
    fn open(root: &Root, path: &str) -> Result<There, Refused> {
        // `Stale`: another file took its name while it was opened.
        let changed = |why| match why {
            Refusal::NotFound | Refusal::NotDir | Refusal::Stale => Refused::Changed,
            why => why.into(),
        };
        let opened = root.open_at(&RelPath::parse(path)?, libc::O_RDONLY | libc::O_NONBLOCK).map_err(changed)?;
        let (file, real) = (File::from(opened.fd), opened.real);
        regular(&file)?;
        let st = fstat(file.as_fd())?;
        let mark = Mark::told(&st);
        let mut bytes = Vec::new();
        if mark.size <= EDIT_MAX {
            (&file).take(EDIT_MAX + 1).read_to_end(&mut bytes)?;
            if bytes.len() as u64 != mark.size || Mark::of(&file)? != mark {
                return Err(Refused::Changed);
            }
        }
        let (folder, leaf) = real.split_leaf().ok_or(Refusal::NotFile)?;
        let (dir, leaf) = (root.open_at(&folder, DIR).map_err(changed)?, leaf.to_os_string());
        let thing = Thing::of(&st, Some(Sha256::digest(&bytes).into()));
        // Opened by its name twice, once the file and once its folder: they must still be the same two.
        match lstat_at(dir.fd.as_fd(), &leaf)? {
            Some(now) if Mark::told(&now) == mark => Ok(There { file, st, mark, bytes, thing, dir, leaf, real }),
            _ => Err(Refused::Changed),
        }
    }

    /// Whether the path still leads to this very file, unchanged, in this folder.
    fn still(&self, root: &Root, path: &str) -> bool {
        let same = || {
            let now = root.open_at(&RelPath::parse(path)?, libc::O_RDONLY | libc::O_NONBLOCK)?;
            let mark = Mark::of(&File::from(now.fd))?;
            Ok::<_, Refusal>(now.real == self.real && mark == self.mark)
        };
        same().unwrap_or(false) && in_place(root, &self.dir)
    }
}

/// Whether the folder held open is still the one its path in the project leads to: one moved out, or a link put in its
/// place, is not.
pub(crate) fn in_place(root: &Root, dir: &Opened) -> bool {
    let id = |at: &Opened| fstat(at.fd.as_fd()).map(|st| (st.st_dev, st.st_ino));
    let now = root.open_at(&dir.real, DIR).and_then(|now| Ok((now.real == dir.real, id(&now)?)));
    now.is_ok_and(|(same, now)| same && id(dir) == Ok(now))
}

/// What is at a name: enough to tell whether it is still what it was. A rename changes a file's `ctime`, so that is no part
/// of it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Thing {
    id: (u64, u64),
    mode: u32,
    names: u64,
    size: i64,
    modified: (i64, i64),
    /// Of a file small enough to be edited, when it can be read.
    digest: Option<[u8; 32]>,
}

impl Thing {
    // The widths differ between systems.
    #[allow(clippy::unnecessary_cast)]
    fn of(st: &libc::stat, digest: Option<[u8; 32]>) -> Thing {
        Thing {
            id: (st.st_dev as u64, st.st_ino as u64),
            mode: st.st_mode as u32,
            names: st.st_nlink as u64,
            size: st.st_size as i64,
            modified: (st.st_mtime as i64, st.st_mtime_nsec as i64),
            digest: digest.filter(|_| st.st_size as u64 <= EDIT_MAX),
        }
    }

    fn as_seen(&self) -> String {
        format!("seen {} {} {}.{}", self.id.1, self.size, self.modified.0, self.modified.1)
    }

    fn at(dir: BorrowedFd, name: &OsStr) -> Result<Option<Thing>, Refusal> {
        let Some(st) = lstat_at(dir, name)? else { return Ok(None) };
        let read = || {
            let flags = libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC;
            let file = File::from(openat(dir, name, flags, 0).ok()?);
            file.metadata().ok()?.is_file().then_some(())?;
            digest_of(&file).ok()
        };
        let digest = if st.st_size as u64 <= EDIT_MAX { read() } else { None };
        Ok(Some(Thing::of(&st, digest)))
    }
}

/// A file's number, size and time as one word, for an upload: a digest of 2 GB takes too long. As one of the words a
/// temporary file may be deleted with, it stands beside the digests of saves. Its disk's number is no part of it, since that
/// may be another one after a restart.
pub(crate) fn as_seen(st: &libc::stat) -> String {
    Thing::of(st, None).as_seen()
}

/// The digest of a file's bytes from its start, one more than can be edited at most.
fn digest_of(file: &File) -> io::Result<[u8; 32]> {
    let (mut hash, mut buf, mut at) = (Sha256::new(), vec![0u8; 64 * 1024], 0u64);
    while at <= EDIT_MAX {
        match file.read_at(&mut buf, at) {
            Ok(0) => break,
            Ok(n) => {
                hash.update(&buf[..n]);
                at += n as u64;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(hash.finalize().into())
}

fn replace(temps: &dyn SaveTemps, save: &Save, base: &str, step: &mut dyn FnMut(Step)) -> Result<Saved, Refused> {
    let there = There::open(save.root, save.path)?;
    let mut scan = text::Scan::new();
    scan.feed(&there.bytes);
    let (is, _) = scan.end(false);
    let old = there.thing.digest;
    let revision = full_revision(&there.mark, old.as_ref().filter(|_| is.is_some()));
    if revision != base {
        return Err(Refused::Changed);
    }
    if let Some(why) = read_only(save.root, save.path, &there.mark, is.as_ref(), save.foreign) {
        // Some of it is asked by the file's name, which may be gone by now or another file's.
        return Err(if there.still(save.root, save.path) { Refused::ReadOnly(why) } else { Refused::Changed });
    }
    // Asked again of the file that is open here: the path may have led elsewhere a moment ago.
    if save.foreign && !may_write(&there.real, &[]) {
        return Err(Refused::ReadOnly(FileReadOnly::Runs));
    }
    let new = as_it_was(is.as_ref().expect("read_only says so of any other file"), save.text);
    if new.len() as u64 > EDIT_MAX {
        return Err(Refused::TooBig);
    }
    if new.as_bytes() == there.bytes {
        // Nothing to write, and nobody who watches the folder has to look.
        return Ok(Saved { revision, size: there.mark.size, mark: Some(there.mark.revision) });
    }
    step(Step::Found);
    let temp = Temp::make(temps, save.root, &there.dir, new.as_bytes(), Like::File(&there), step)?;
    let known: Vec<String> = [Some(temp.digest), old].iter().flatten().map(|d| hex(d)).collect();
    if let Err(e) = temps.temp_ready(temp.id, &known) {
        temp.remove();
        return Err(e.into());
    }
    step(Step::Ready);
    // The daemon's own writes to the file, a plugin's among them, wait for each other.
    let _guard = lock(save.root, &there.real);
    if !there.still(save.root, save.path) {
        temp.remove();
        return Err(Refused::Changed);
    }
    step(Step::Checked);
    match exchange(there.dir.fd.as_fd(), &temp.name, &there.leaf) {
        Ok(true) => {}
        // Compared once more, as close to the rename as this disk allows.
        Ok(false) => {
            let now = Thing::at(there.dir.fd.as_fd(), &there.leaf);
            if now.ok().flatten().as_ref() != Some(&there.thing) || !in_place(save.root, &there.dir) {
                temp.remove();
                return Err(Refused::Changed);
            }
            temp.rename(&there.leaf, false)?;
            step(Step::Swapped);
            return temp.finish();
        }
        Err(e) => {
            temp.remove();
            // Its name is gone: deleted or renamed by somebody.
            let gone = e.raw_os_error() == Some(libc::ENOENT);
            return Err(if gone { Refused::Changed } else { e.into() });
        }
    }
    step(Step::Swapped);
    let out = Thing::at(there.dir.fd.as_fd(), &temp.name);
    if out != Ok(Some(there.thing.clone())) || !in_place(save.root, &there.dir) {
        return Err(put_back(temp, &there.leaf, step));
    }
    let saved = temp.settled();
    step(Step::Settled);
    temp.remove();
    saved
}

/// The text goes away again, and what others put at `leaf` stays there. Why the save is refused. Only the refused text is
/// deleted, and only as it was written: anything else that ends up under the temporary name can be the only copy of
/// somebody's text.
fn put_back(temp: Temp, leaf: &OsStr, step: &mut dyn FnMut(Step)) -> Refused {
    let ours = Some(temp.thing());
    // What was last put at the name. When it comes out as it went in, nobody wrote after what has just gone back.
    let mut put = ours.clone();
    for _ in 0..TURNS {
        let theirs = Thing::at(temp.dir, &temp.name).ok().flatten();
        step(Step::Back);
        // It also fails when the name is gone. Deleted or renamed cannot be told apart, and renamed it was with the
        // refused text in it: what is here would be nowhere else.
        if !matches!(exchange(temp.dir, &temp.name, leaf), Ok(true)) {
            break;
        }
        let out = Thing::at(temp.dir, &temp.name).ok().flatten();
        if out.is_some() && out == put {
            if out != ours {
                break;
            }
            temp.remove();
            return Refused::Changed;
        }
        put = theirs;
    }
    temp.keep()
}

/// Makes the file anew where it was, never over one that is there.
fn create(temps: &dyn SaveTemps, save: &Save, step: &mut dyn FnMut(Step)) -> Result<Saved, Refused> {
    if save.text.len() as u64 > EDIT_MAX {
        return Err(Refused::TooBig);
    }
    let (dir, leaf) = save.root.parent(&RelPath::parse(save.path)?)?;
    let real = dir.real.join(&leaf);
    save.root.refuse_never(&real)?;
    if save.foreign && !may_write(&real, &[]) {
        return Err(Refused::ReadOnly(FileReadOnly::Runs));
    }
    if lstat_at(dir.fd.as_fd(), &leaf)?.is_some() {
        return Err(Refused::Changed);
    }
    step(Step::Found);
    let like = save.mode.map_or(Like::New, Like::Gone);
    let temp = Temp::make(temps, save.root, &dir, save.text.as_bytes(), like, step)?;
    if let Err(e) = temps.temp_ready(temp.id, &[hex(&temp.digest)]) {
        temp.remove();
        return Err(e.into());
    }
    step(Step::Ready);
    let _guard = lock(save.root, &real);
    if !in_place(save.root, &dir) {
        temp.remove();
        return Err(Refused::Changed);
    }
    step(Step::Checked);
    temp.rename(&leaf, true)?;
    step(Step::Swapped);
    if !in_place(save.root, &dir) {
        // The folder was moved away in that moment, perhaps out of the project: the new file does not stay in it, unless
        // somebody has written to it there.
        let ours = Ok(Some(temp.thing()));
        if Thing::at(temp.dir, &leaf) != ours || rename_new(temp.dir, &leaf, &temp.name).is_err() {
            temps.temp_done(temp.id);
            return Err(Refused::Changed);
        }
        // Compared once more under a name nobody writes to.
        if Thing::at(temp.dir, &temp.name) != ours {
            return Err(temp.keep());
        }
        temp.remove();
        return Err(Refused::Changed);
    }
    temp.finish()
}

/// The new text with the line ends and the byte order mark of the file it replaces, which an editor does not keep. Where
/// the ends are mixed, each line has the one the text gives it.
pub(crate) fn as_it_was(is: &FileText, text: &str) -> String {
    let text = text.strip_prefix(BOM).unwrap_or(text);
    let text = match is.line_ends {
        LineEnds::Mixed => text.to_string(),
        LineEnds::Lf => text.replace("\r\n", "\n"),
        LineEnds::Crlf => text.replace("\r\n", "\n").replace('\n', "\r\n"),
    };
    if is.bom { format!("{BOM}{text}") } else { text }
}

/// What the new file is like, but for its text.
enum Like<'a> {
    /// The file it replaces: its owner, mode, access list and attributes.
    File(&'a There),
    /// One that is gone, of which only the mode is known.
    Gone(u32),
    /// Any new file there: what the daemon's umask leaves it.
    New,
}

/// The new text beside its target, recorded in the store.
struct Temp<'a> {
    temps: &'a dyn SaveTemps,
    id: i64,
    dir: BorrowedFd<'a>,
    name: OsString,
    file: File,
    digest: [u8; 32],
    /// Once it was filled.
    st: libc::stat,
}

impl<'a> Temp<'a> {
    /// Records, makes and fills it, all on the disk when it answers.
    fn make(
        temps: &'a dyn SaveTemps,
        root: &Root,
        dir: &'a Opened,
        new: &[u8],
        like: Like,
        step: &mut dyn FnMut(Step),
    ) -> Result<Temp<'a>, Refused> {
        let folder: Option<Vec<&str>> = dir.real.names().iter().map(|n| n.to_str()).collect();
        let name = temp_name();
        let record = SaveTemp {
            root: root.real().to_path_buf(),
            folder: folder.ok_or(Refusal::BadPath)?.join("/"),
            name: name.clone(),
            known: None,
        };
        let id = temps.add_temp(&record)?;
        step(Step::Recorded);
        let (name, dir) = (OsString::from(name), dir.fd.as_fd());
        let flags = libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        let mode = if matches!(like, Like::New) { 0o666 } else { 0o600 };
        let made = openat(dir, &name, flags, mode).map_err(Refused::from).and_then(|fd| {
            let file = File::from(fd);
            fill(&file, new, like, step)?;
            let st = fstat(file.as_fd())?;
            Ok((file, st))
        });
        match made {
            Ok((file, st)) => {
                step(Step::Filled);
                Ok(Temp { temps, id, dir, name, file, digest: Sha256::digest(new).into(), st })
            }
            Err(e) => {
                forget(temps, id, dir, &name);
                Err(e)
            }
        }
    }

    fn thing(&self) -> Thing {
        Thing::of(&self.st, Some(self.digest))
    }

    /// Renames it to `leaf`: over what is there, or `new`, only when nothing is. It is removed when that fails.
    fn rename(&self, leaf: &OsStr, new: bool) -> Result<(), Refused> {
        let done = match new {
            true => rename_new(self.dir, &self.name, leaf),
            false => rename_at(self.dir, &self.name, self.dir, leaf, false),
        };
        done.map_err(|e| {
            forget(self.temps, self.id, self.dir, &self.name);
            if e == Refusal::Exists { Refused::Changed } else { e.into() }
        })
    }

    /// After a rename: the temporary name is gone, and with it the record.
    fn finish(self) -> Result<Saved, Refused> {
        let saved = self.settled();
        self.temps.temp_done(self.id);
        saved
    }

    /// The file under its name now. Its folder is on the disk too, so a power cut does not take back what was said to be
    /// saved.
    fn settled(&self) -> Result<Saved, Refused> {
        let mark = Mark::of(&self.file)?;
        // Looked at after the mark: somebody may have written to the new file already.
        let untouched = digest_of(&self.file).is_ok_and(|now| now == self.digest);
        if let Ok(dir) = self.dir.try_clone_to_owned() {
            let _ = File::from(dir).sync_all();
        }
        Ok(Saved {
            // With the digest of the text that was saved: if another is there by now, the next save finds out.
            revision: full_revision(&mark, Some(&self.digest)),
            size: self.st.st_size as u64,
            mark: untouched.then_some(mark.revision),
        })
    }

    fn remove(self) {
        forget(self.temps, self.id, self.dir, &self.name);
    }

    /// Leaves what is under the temporary name there: a text of somebody else. Without its record, so no later start takes
    /// it for a save's own.
    fn keep(self) -> Refused {
        self.temps.temp_done(self.id);
        if matches!(lstat_at(self.dir, &self.name), Ok(None)) {
            // Somebody took it already.
            return Refused::Changed;
        }
        let name = self.name.to_string_lossy().into_owned();
        eprintln!("files.save: a text somebody wrote during a save is kept beside its file, as {name}");
        Refused::Kept(name)
    }
}

/// Deletes a temporary file, then its record. The record stays while the file does.
pub(crate) fn forget(temps: &dyn SaveTemps, id: i64, dir: BorrowedFd, name: &OsStr) {
    if matches!(unlink_at(dir, name, false), Ok(()) | Err(Refusal::NotFound)) {
        temps.temp_done(id);
    }
}

fn fill(file: &File, new: &[u8], like: Like, step: &mut dyn FnMut(Step)) -> Result<(), Refused> {
    // All of it before the text: nobody reads that here who may not read it there.
    match like {
        Like::File(old) => {
            keep_owner(file, &old.st)?;
            // `st_mode` is 32 bits on Linux and 16 on macOS. Never set-id: a write takes it off a file as well.
            #[allow(clippy::unnecessary_cast)]
            set_mode(file, old.st.st_mode as u32)?;
            attributes::copy(&old.file, file)?;
        }
        Like::Gone(mode) => set_mode(file, mode)?,
        Like::New => {}
    }
    let (first, rest) = new.split_at(new.len() / 2);
    let mut to = file;
    to.write_all(first)?;
    step(Step::Half);
    to.write_all(rest)?;
    file.sync_all()?;
    Ok(())
}

pub(crate) fn set_mode(file: &File, mode: u32) -> io::Result<()> {
    // SAFETY: a valid descriptor.
    match unsafe { libc::fchmod(file.as_raw_fd(), (mode & 0o777) as libc::mode_t) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

/// Gives `file` the owner and the group of `st`. A group this user is not in cannot be kept: then the save goes on only
/// when that group may do no more than everybody, so nobody loses the file by it.
fn keep_owner(file: &File, st: &libc::stat) -> Result<(), Refused> {
    let made = fstat(file.as_fd())?;
    if (made.st_uid, made.st_gid) == (st.st_uid, st.st_gid) {
        return Ok(());
    }
    // SAFETY: a valid descriptor.
    if unsafe { libc::fchown(file.as_raw_fd(), st.st_uid, st.st_gid) } == 0 {
        return Ok(());
    }
    let group_matters = (st.st_mode >> 3) & 7 != st.st_mode & 7;
    match made.st_uid != st.st_uid || group_matters {
        true => Err(Refused::ReadOnly(FileReadOnly::NoWrite)),
        false => Ok(()),
    }
}

/// Swaps two names of one folder in one step; false where the disk cannot.
pub(crate) fn exchange(dir: BorrowedFd, a: &OsStr, b: &OsStr) -> io::Result<bool> {
    #[cfg(test)]
    if plain_disk::here() {
        return Ok(false);
    }
    let c = |name: &OsStr| CString::new(name.as_bytes()).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL));
    let (a, b, dir) = (c(a)?, c(b)?, dir.as_raw_fd());
    #[cfg(target_os = "linux")]
    // SAFETY: a valid descriptor and C strings.
    let r = unsafe { libc::renameat2(dir, a.as_ptr(), dir, b.as_ptr(), libc::RENAME_EXCHANGE) };
    #[cfg(target_os = "macos")]
    // SAFETY: a valid descriptor and C strings.
    let r = unsafe { libc::renameatx_np(dir, a.as_ptr(), dir, b.as_ptr(), libc::RENAME_SWAP) };
    if r == 0 {
        return Ok(true);
    }
    let e = io::Error::last_os_error();
    if no_such_rename(&e) { Ok(false) } else { Err(e) }
}

/// A file's access list and extended attributes (a Mac's tags, a Linux system's `user.*`), exactly: what the new file got
/// from its folder and the old one has not is taken off. One that cannot be kept stops the save: nothing of the file is
/// lost in silence.
#[cfg(target_os = "macos")]
mod attributes {
    use std::ffi::{c_int, c_void};

    use super::*;

    /// `ACL_TYPE_EXTENDED`, the only kind a Mac has.
    const EXTENDED: c_int = 0x100;

    // Of the system's library; the `libc` crate has none of them.
    unsafe extern "C" {
        fn acl_init(count: c_int) -> *mut c_void;
        fn acl_get_fd_np(fd: c_int, kind: c_int) -> *mut c_void;
        fn acl_set_fd_np(fd: c_int, acl: *mut c_void, kind: c_int) -> c_int;
        fn acl_free(acl: *mut c_void) -> c_int;
    }

    struct List(*mut c_void);

    impl Drop for List {
        fn drop(&mut self) {
            // SAFETY: made by the calls below, and freed once.
            unsafe { acl_free(self.0) };
        }
    }

    /// The file's access list, when it has one.
    fn list(file: &File) -> io::Result<Option<List>> {
        // SAFETY: a valid descriptor; the list is owned by the answer.
        let list = unsafe { acl_get_fd_np(file.as_raw_fd(), EXTENDED) };
        if !list.is_null() {
            return Ok(Some(List(list)));
        }
        let e = io::Error::last_os_error();
        match e.raw_os_error() {
            Some(libc::ENOENT | libc::ENOTSUP) => Ok(None),
            _ => Err(e),
        }
    }

    pub(super) fn copy(from: &File, to: &File) -> io::Result<()> {
        // SAFETY: valid descriptors, and no state.
        if unsafe { libc::fcopyfile(from.as_raw_fd(), to.as_raw_fd(), std::ptr::null_mut(), libc::COPYFILE_XATTR) } != 0
        {
            return Err(io::Error::last_os_error());
        }
        // Not by `fcopyfile`, which leaves on the new file what its folder handed down.
        let list = match (list(from)?, list(to)?) {
            (None, None) => return Ok(()),
            (Some(old), _) => old,
            (None, Some(_)) => {
                // SAFETY: takes a number; an empty list, owned here.
                let none = unsafe { acl_init(0) };
                if none.is_null() {
                    return Err(io::Error::last_os_error());
                }
                List(none)
            }
        };
        // SAFETY: a valid descriptor and list.
        match unsafe { acl_set_fd_np(to.as_raw_fd(), list.0, EXTENDED) } {
            0 => Ok(()),
            _ => Err(io::Error::last_os_error()),
        }
    }
}

#[cfg(target_os = "linux")]
mod attributes {
    use std::ffi::CStr;
    use std::os::fd::RawFd;

    use super::*;

    /// The system's own bound for a list of names and for a value.
    const MOST: usize = 64 * 1024;
    /// The two kinds of access list. A folder can hand one down, so they are asked for whether the old file has one or not.
    const LISTS: [&CStr; 2] = [c"system.posix_acl_access", c"system.nfs4_acl"];

    pub(super) fn copy(from: &File, to: &File) -> io::Result<()> {
        let (from, to) = (from.as_raw_fd(), to.as_raw_fd());
        for list in LISTS {
            let old = get(from, list)?;
            if old != get(to, list)? {
                set(to, list, old.as_deref())?;
            }
        }
        let mut names = vec![0u8; MOST];
        // SAFETY: a valid descriptor, and a buffer of the size given.
        let n = unsafe { libc::flistxattr(from, names.as_mut_ptr().cast(), names.len()) };
        if n < 0 {
            let e = io::Error::last_os_error();
            return if e.raw_os_error() == Some(libc::ENOTSUP) { Ok(()) } else { Err(e) };
        }
        for name in names[..n as usize].split_inclusive(|b| *b == 0) {
            let Ok(name) = CStr::from_bytes_with_nul(name) else { continue };
            // The rest (`security.*`, `trusted.*`, more of `system.*`) is the system's, which gives the new file its own.
            if name.to_bytes().starts_with(b"user.") {
                set(to, name, get(from, name)?.as_deref())?;
            }
        }
        Ok(())
    }

    /// An attribute's value; `None` when the file has none, or the disk no such attributes.
    fn get(file: RawFd, name: &CStr) -> io::Result<Option<Vec<u8>>> {
        let mut value = vec![0u8; MOST];
        // SAFETY: a valid descriptor, a C string, and a buffer of the size given.
        let n = unsafe { libc::fgetxattr(file, name.as_ptr(), value.as_mut_ptr().cast(), value.len()) };
        if n < 0 {
            let e = io::Error::last_os_error();
            return if matches!(e.raw_os_error(), Some(libc::ENODATA | libc::ENOTSUP)) { Ok(None) } else { Err(e) };
        }
        value.truncate(n as usize);
        Ok(Some(value))
    }

    /// Gives an attribute this value, or takes it off.
    fn set(file: RawFd, name: &CStr, value: Option<&[u8]>) -> io::Result<()> {
        let done = match value {
            // SAFETY: a valid descriptor, a C string, and a value of the length given.
            Some(v) => unsafe { libc::fsetxattr(file, name.as_ptr(), v.as_ptr().cast(), v.len(), 0) },
            // SAFETY: a valid descriptor and C string.
            None => unsafe { libc::fremovexattr(file, name.as_ptr()) },
        };
        match done {
            0 => Ok(()),
            _ => match io::Error::last_os_error() {
                // Gone already.
                e if value.is_none() && e.raw_os_error() == Some(libc::ENODATA) => Ok(()),
                e => Err(e),
            },
        }
    }
}

/// Removes what the saves and uploads of an earlier run left: `left`, the records from before this one's first save. A file
/// is deleted only under a recorded name, and once its save may have swapped the two, only when it is that save's text or
/// the one it was based on (an upload's: the file sent, or the one the person said Replace of): any other is somebody's,
/// and stays. A mode given to the old file in the last moment before
/// such a crash goes with it: only texts are told apart.
pub fn sweep(fence: &dyn Fence, temps: &dyn SaveTemps, left: Vec<(i64, SaveTemp)>) {
    for (id, temp) in left {
        // A folder that is not there now (a disk not plugged in) is looked at again at the next start.
        let Ok(root) = super::root(fence, &temp.root) else { continue };
        let dir = match RelPath::parse(&temp.folder).and_then(|folder| root.open_at(&folder, DIR)) {
            Ok(dir) => dir,
            Err(Refusal::NotFound | Refusal::NotDir | Refusal::Outside) => {
                temps.temp_done(id);
                continue;
            }
            Err(_) => continue,
        };
        let name = OsStr::new(&temp.name);
        let ours = match (&temp.known, Thing::at(dir.fd.as_fd(), name)) {
            (_, Err(_)) => continue,
            (_, Ok(None)) => true,
            (None, Ok(Some(_))) => true,
            (Some(known), Ok(Some(is))) => {
                known.contains(&is.as_seen()) || is.digest.is_some_and(|d| known.contains(&hex(&d)))
            }
        };
        if ours && own_temp(&temp.name) {
            forget(temps, id, dir.fd.as_fd(), name);
        } else {
            eprintln!("files.save: a file written while agentloft was stopped in a save is kept as {}", temp.name);
            temps.temp_done(id);
        }
    }
}

/// For the tests: a disk that can do no more than a plain rename, as FAT, for the thread that asks for it.
#[cfg(test)]
pub(crate) mod plain_disk {
    use std::cell::Cell;

    thread_local! {
        static HERE: Cell<bool> = const { Cell::new(false) };
    }

    pub(crate) fn here() -> bool {
        HERE.get()
    }

    pub(crate) fn set(on: bool) {
        HERE.set(on);
    }
}

#[cfg(test)]
#[path = "save_tests.rs"]
mod tests;
