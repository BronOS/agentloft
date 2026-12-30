//! Files opened in a project's windows (ADRs 0055, 0056): which file a path names, what the daemon says of it, how it
//! is saved ([`save`]), what opens it ([`rules`]), how a change on the disk is noticed ([`watch`]) and what lies near
//! it ([`beside`]). Every lookup goes through the fence, so nothing outside the project's folder is opened, or outside
//! one the person allowed ([`allowed`]). Blocking: off the async workers.

use std::fs::File;
use std::io::Read;
use std::os::fd::{AsFd, AsRawFd};
use std::path::Path;

use agentloft_protocol::{FileForm, FileReadOnly, FileText, WireError};
use sha2::{Digest as _, Sha256};

use crate::plugins::fence::{Refusal, RelPath, Root, may_write};
use crate::plugins::files::{fstat, revision};
use crate::plugins::ports::{Fence, Granted};

pub mod allowed;
mod away;
pub mod beside;
pub mod command;
pub mod moved;
pub mod openers;
pub mod own;
pub mod rules;
pub mod save;
pub(crate) mod text;
pub mod watch;

/// The largest text that is edited.
pub const EDIT_MAX: u64 = 5 << 20;
/// How much of a text is shown.
pub const TEXT_MAX: u64 = 16 << 20;
/// The largest file a view gets as bytes.
pub const BYTES_MAX: u64 = 64 << 20;
/// How often a file that changes while it is read is read again.
const TRIES: usize = 3;

/// A project's folder, opened for reading its files.
pub fn root(fence: &dyn Fence, folder: &Path) -> Result<Root, WireError> {
    fence.root(&Granted { path: folder.to_path_buf(), write: false, also: Vec::new() })
}

/// The path a pane keeps for the file `typed` names: beneath the root, links followed, as the disk spells it, so one
/// file has one path. `typed` is relative to `folder`, or absolute in it.
pub fn find(root: &Root, folder: &Path, typed: &str) -> Result<String, Refusal> {
    let (path, file) = named(root, folder, typed)?;
    regular(&file)?;
    Ok(path)
}

/// [`find`], for a folder too, and what was opened there. The project's own folder is no path in it.
pub fn named(root: &Root, folder: &Path, typed: &str) -> Result<(String, File), Refusal> {
    let rel = match Path::new(typed) {
        path if path.is_absolute() => {
            let rest = path.strip_prefix(folder).or_else(|_| path.strip_prefix(root.real()));
            RelPath::parse(rest.map_err(|_| Refusal::Outside)?.to_str().ok_or(Refusal::BadPath)?)?
        }
        _ => RelPath::parse(typed)?,
    };
    let opened = root.open_at(&rel, libc::O_RDONLY | libc::O_NONBLOCK)?;
    let real = root.spelled(&opened);
    if real.is_root() {
        return Err(Refusal::NotFile);
    }
    let names: Option<Vec<&str>> = real.names().iter().map(|n| n.to_str()).collect();
    Ok((names.ok_or(Refusal::BadPath)?.join("/"), File::from(opened.fd)))
}

/// Whether the file at a pane's `path` looks like text, told from its start alone; one that cannot be read is not.
pub fn is_text(root: &Root, path: &str) -> bool {
    open(root, path).is_ok_and(|file| begins_as_text(&file))
}

/// [`is_text`], of a file that is open, from where it stands.
fn begins_as_text(file: &File) -> bool {
    let mut start = Vec::new();
    let read = file.take(text::SNIFFED as u64).read_to_end(&mut start).is_ok();
    let mut scan = text::Scan::new();
    scan.feed(&start);
    read && !scan.is_binary()
}

/// Refuses all but a regular file (a folder, a pipe, a device).
fn regular(file: &File) -> Result<(), Refusal> {
    match file.metadata().map_err(|e| Refusal::from_io(&e))?.is_file() {
        true => Ok(()),
        false => Err(Refusal::NotFile),
    }
}

/// Where the file at a pane's `path` really is: the project's real folder, and the path in it, which has no link either.
pub fn whole(root: &Root, path: &str) -> Result<String, Refusal> {
    let whole = root.real().join(path);
    whole.to_str().map(str::to_string).ok_or(Refusal::BadPath)
}

/// Whether the file says itself which app opens it. macOS keeps that beside the bytes, and any program may write it: the
/// file would then open with another app than the person has for its kind.
#[cfg(target_os = "macos")]
pub fn has_own_app(file: &File) -> bool {
    let name = c"com.apple.LaunchServices.OpenWith";
    // SAFETY: a valid descriptor and C string; without a buffer it only answers the value's size.
    let size = unsafe { libc::fgetxattr(file.as_raw_fd(), name.as_ptr(), std::ptr::null_mut(), 0, 0, 0) };
    // One that cannot be asked counts as one that has it.
    size >= 0 || !matches!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ENOATTR | libc::ENOTSUP))
}

#[cfg(not(target_os = "macos"))]
pub fn has_own_app(_: &File) -> bool {
    false
}

/// Opens the file at a pane's `path`, never waiting for a pipe.
pub fn open(root: &Root, path: &str) -> Result<File, Refusal> {
    let file = File::from(root.open_at(&RelPath::parse(path)?, libc::O_RDONLY | libc::O_NONBLOCK)?.fd);
    regular(&file)?;
    Ok(file)
}

/// A file at one moment. Taken before its bytes are read, so the bytes are never older than what it says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mark {
    pub size: u64,
    pub revision: String,
    id: (u64, u64),
    /// How many names it has.
    names: u64,
    owner: u32,
    mode: u32,
}

impl Mark {
    pub fn of(file: &File) -> Result<Mark, Refusal> {
        Ok(Mark::told(&fstat(file.as_fd())?))
    }

    pub(crate) fn told(st: &libc::stat) -> Mark {
        // The widths differ between systems.
        #[allow(clippy::unnecessary_cast)]
        let (id, names, mode) = ((st.st_dev as u64, st.st_ino as u64), st.st_nlink as u64, st.st_mode as u32 & 0o777);
        Mark { size: st.st_size as u64, revision: revision(st), id, names, owner: st.st_uid, mode }
    }

    /// Whether what was read since this mark can still be this file's: nothing changed, or it is the same file and
    /// bigger. A log an agent writes grows all the time, and must open all the same. A file written anew and longer looks
    /// just like it here: only the bytes themselves ([`Digest`]) tell the two apart.
    pub fn holds(&self, now: &Mark) -> bool {
        self.revision == now.revision || (self.id == now.id && now.size > self.size)
    }
}

/// A hash of a file's bytes, as they go by.
#[derive(Clone, Default)]
pub struct Digest {
    hash: Sha256,
    /// The last few bytes, not in `hash` yet: the end of a text that is cut may be left out.
    last: Vec<u8>,
}

impl Digest {
    /// The most bytes that can be left out: a character of UTF-8 without its last byte.
    const HELD: usize = 3;

    pub fn feed(&mut self, chunk: &[u8]) {
        self.last.extend_from_slice(chunk);
        let sure = self.last.len().saturating_sub(Self::HELD);
        self.hash.update(&self.last[..sure]);
        self.last.drain(..sure);
    }

    /// Of all bytes fed but the last `left_out`, at most [`Self::HELD`].
    pub fn without(&self, left_out: usize) -> [u8; 32] {
        let end = self.last.len().saturating_sub(left_out);
        self.hash.clone().chain_update(&self.last[..end]).finalize().into()
    }
}

/// What a file is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Look {
    pub mark: Mark,
    /// `None`: no text.
    pub text: Option<FileText>,
    /// How many bytes of the text are shown: all, or as many whole characters as fit [`TEXT_MAX`].
    pub shown: u64,
    /// Of the bytes a view gets in the form it was looked at for: a text's `shown` ones, else all of them.
    pub digest: [u8; 32],
    pub read_only: Option<FileReadOnly>,
}

impl Look {
    /// The file's revision, as a window gets it and a save names it.
    pub fn revision(&self) -> String {
        let editable = self.text.is_some() && self.mark.size <= EDIT_MAX;
        full_revision(&self.mark, editable.then_some(&self.digest))
    }
}

/// A mark's revision, and for text that can be edited its bytes' as well: a save must never go over a write that left the
/// size as it was within one tick of the disk's clock, which the mark alone does not show.
fn full_revision(mark: &Mark, bytes: Option<&[u8; 32]>) -> String {
    bytes.map_or_else(|| mark.revision.clone(), |b| format!("{}{}", mark.revision, hex(&b[..8])))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Looks at the file at a pane's `path`, for a view that wants its bytes in `form`. Refused as [`Refusal::Stale`] when it
/// changes each time it is read. `foreign`: what opens it is a plugin that is not agentloft's own.
pub fn look(root: &Root, path: &str, form: Option<FileForm>, foreign: bool) -> Result<Look, Refusal> {
    look_while(root, path, form, foreign, || {})
}

/// [`look`], with what tests do to the file between its mark and its bytes.
fn look_while(
    root: &Root,
    path: &str,
    form: Option<FileForm>,
    foreign: bool,
    mut meanwhile: impl FnMut(),
) -> Result<Look, Refusal> {
    let mut before = None;
    for _ in 0..TRIES {
        let mut file = match open(root, path) {
            // Replaced while it was opened: the new one is there now.
            Err(Refusal::Stale) => continue,
            file => file?,
        };
        let mark = Mark::of(&file)?;
        meanwhile();
        let got = read_marked(&mut file, mark.size, form, before.as_ref())?;
        let now = Mark::of(&file)?;
        // One that grew is believed once the bytes read before the mark are still there after it: then it was added to,
        // not written anew.
        if mark.revision == now.revision || (mark.holds(&now) && got.goes_on) {
            let read_only = read_only(root, path, &mark, got.text.as_ref(), foreign);
            return Ok(Look { mark, text: got.text, shown: got.shown, digest: got.digest, read_only });
        }
        before = Some(got.read);
    }
    Err(Refusal::Stale)
}

/// How many bytes were read from a file's start, and their digest.
type Start = (u64, [u8; 32]);

struct Got {
    text: Option<FileText>,
    shown: u64,
    digest: [u8; 32],
    read: Start,
    /// It begins with the bytes the read before it got.
    goes_on: bool,
}

/// Reads the first `size` bytes, as many as `form` needs: what they are as text is told from up to [`TEXT_MAX`] of them.
fn read_marked(file: &mut File, size: u64, form: Option<FileForm>, before: Option<&Start>) -> Result<Got, Refusal> {
    let whole = form == Some(FileForm::Bytes) && size <= BYTES_MAX;
    let mut src = file.take(if whole { size } else { size.min(TEXT_MAX) });
    let (mut scan, mut digest) = (text::Scan::new(), Digest::default());
    let mut buf = vec![0u8; 64 * 1024];
    let (mut read, mut goes_on) = (0u64, false);
    loop {
        // Each part ends where the read before ended, or where a text's end is.
        let mut part = buf.len() as u64;
        for end in before.map(|b| b.0).into_iter().chain([TEXT_MAX]) {
            if read < end {
                part = part.min(end - read);
            }
        }
        goes_on |= before.is_some_and(|b| b.0 > 0 && b.0 == read && b.1 == digest.without(0));
        if scan.is_binary() && !whole {
            break;
        }
        match src.read(&mut buf[..part as usize]) {
            Ok(0) => break,
            Ok(n) => {
                if read < TEXT_MAX && !scan.is_binary() {
                    scan.feed(&buf[..n]);
                }
                digest.feed(&buf[..n]);
                read += n as u64;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(Refusal::from_io(&e)),
        }
    }
    let (text, left_out) = scan.end(size > TEXT_MAX);
    let all = digest.without(0);
    Ok(Got {
        text,
        shown: read.min(TEXT_MAX) - left_out as u64,
        digest: if whole { all } else { digest.without(left_out) },
        read: (read, all),
        goes_on,
    })
}

/// Why the person cannot edit the file; the one that says most first.
fn read_only(root: &Root, path: &str, mark: &Mark, text: Option<&FileText>, foreign: bool) -> Option<FileReadOnly> {
    match text {
        None => Some(FileReadOnly::NotText),
        Some(t) if !t.utf8 => Some(FileReadOnly::NotUtf8),
        Some(_) if mark.size > EDIT_MAX => Some(FileReadOnly::TooBig),
        Some(_) if mark.names > 1 => Some(FileReadOnly::HardLinks),
        Some(_) if !(may_change(root, path) && ours(mark)) => Some(FileReadOnly::NoWrite),
        Some(_) if foreign && runs(root, path) => Some(FileReadOnly::Runs),
        Some(_) => None,
    }
}

/// Whether the file is this user's. A save puts a new file in its place, which would be this user's from then on.
fn ours(mark: &Mark) -> bool {
    // SAFETY: takes nothing and cannot fail.
    let me = unsafe { libc::geteuid() };
    me == 0 || mark.owner == me
}

/// Whether the file, wherever its path leads, can make something run: the plugins' deny list. What cannot be told is.
fn runs(root: &Root, path: &str) -> bool {
    let real = RelPath::parse(path).and_then(|rel| root.open_at(&rel, libc::O_RDONLY | libc::O_NONBLOCK));
    real.map_or(true, |at| !may_write(&at.real, &[]))
}

/// Whether the system lets this user write the file and put another in its folder, as a save does. Only told: a save
/// finds out for itself. A folder that cannot be opened takes no save, and is no reason not to show the file.
fn may_change(root: &Root, path: &str) -> bool {
    let Ok((folder, name)) = RelPath::parse(path).and_then(|rel| root.parent(&rel)) else { return false };
    let writable = |name: &std::ffi::OsStr| {
        std::ffi::CString::new(std::os::unix::ffi::OsStrExt::as_bytes(name)).is_ok_and(|name| {
            // SAFETY: a valid descriptor and C string.
            unsafe { libc::faccessat(folder.fd.as_raw_fd(), name.as_ptr(), libc::W_OK, 0) == 0 }
        })
    };
    writable(&name) && writable(".".as_ref())
}

#[cfg(test)]
mod tests;
